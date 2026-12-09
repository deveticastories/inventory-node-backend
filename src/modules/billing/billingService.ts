import mongoose from "mongoose";
import BillingModel, { type BillingProduct } from "../../models/billingModel";
import CustomerModel from "../../models/customerModel";
import UAEMainStockModel from "../../models/uaeMainStockModel";
import ReceiptEntryModel from "../../models/receiptEntryModel";
import UAEStoreStockTransferModel from "../../models/uaeStoreStockTransferModel";
import {
    createBilling,
    findAllBillings,
    findBillingById,
    updateBillingById,
    softDeleteBillingById,
    generateInvoiceNo, updateBillingPaymentStatus
} from "./billingRepository";
import { round2 } from "../../utils/errorStatus";
import { dayKey, todayKey } from "../../utils/date";

type BillingInput = {
    date?: string | Date;
    customer: string;
    products: Array<{
        uaeMainStock: string;
        qty: number;
        unitPrice: number;
    }>;
};

type StockLine = { uaeMainStock: string; qty: number };

const isValidObjectId = (value: unknown): value is string =>
    typeof value === "string" && mongoose.Types.ObjectId.isValid(value);

const parseDate = (date: unknown) => {
    const value = date ? new Date(date as string) : new Date();

    if (Number.isNaN(value.getTime())) {
        throw new Error("BILLING_DATE_INVALID");
    }

    if (dayKey(value) > todayKey()) {
        throw new Error("BILLING_DATE_IN_FUTURE");
    }

    return value;
};

const validateCustomer = async (customer: unknown) => {
    if (!isValidObjectId(customer)) {
        throw new Error("CUSTOMER_ID_INVALID");
    }

    const exists = await CustomerModel.exists({
        _id: customer,
        isDeleted: false,
    });

    if (!exists) {
        throw new Error("CUSTOMER_NOT_FOUND");
    }

    return new mongoose.Types.ObjectId(customer);
};

/** Builds invoice lines from UAE_MAIN STORE rows (style no, product, cost). */
const prepareProducts = async (
    products: unknown,
): Promise<BillingProduct[]> => {
    if (!Array.isArray(products) || products.length === 0) {
        throw new Error("BILLING_PRODUCTS_REQUIRED");
    }

    for (const product of products) {
        if (!isValidObjectId(product?.uaeMainStock)) {
            throw new Error("UAE_MAIN_STOCK_ID_INVALID");
        }

        if (!Number.isInteger(product.qty) || product.qty < 1) {
            throw new Error("BILLING_QTY_INVALID");
        }

        if (
            typeof product.unitPrice !== "number" ||
            !Number.isFinite(product.unitPrice) ||
            round2(product.unitPrice) <= 0
        ) {
            throw new Error("UNIT_PRICE_INVALID");
        }
    }

    const ids = [...new Set(products.map((product) => product.uaeMainStock))];
    const stockRows = await UAEMainStockModel.find({
        _id: { $in: ids },
        isDeleted: false,
    }).lean<any[]>();

    const stockById = new Map(stockRows.map((row) => [row._id.toString(), row]));

    return products.map((product) => {
        const stock = stockById.get(product.uaeMainStock);

        if (!stock) {
            throw new Error("UAE_MAIN_STOCK_NOT_FOUND");
        }

        // Prices are in fils: round first so the stored unit price and amount always agree.
        const unitPrice = round2(product.unitPrice);

        // Never sell below landed cost (purchase + spread expenses, in AED).
        if (unitPrice < round2(Number(stock.costAED ?? 0))) {
            throw new Error("BILLING_PRICE_BELOW_COST");
        }

        return {
            uaeMainStock: stock._id,
            styleNo: stock.styleNo,
            productName: stock.productName,
            qty: product.qty,
            unitPrice,
            costAED: stock.costAED,
            amount: round2(product.qty * unitPrice),
        };
    });
};

const groupQty = (lines: StockLine[]) => {
    const qty = new Map<string, number>();

    for (const line of lines) {
        const key = String(line.uaeMainStock);
        qty.set(key, (qty.get(key) ?? 0) + line.qty);
    }

    return qty;
};

const restoreStock = async (lines: StockLine[]) => {
    for (const [id, qty] of groupQty(lines)) {
        await UAEMainStockModel.updateOne({ _id: id }, { $inc: { qty } });
    }
};

/** Deducts qty from UAE_MAIN STORE; all-or-nothing. */
const deductStock = async (lines: StockLine[]) => {
    const deducted: StockLine[] = [];

    for (const [id, qty] of groupQty(lines)) {
        const result = await UAEMainStockModel.updateOne(
            { _id: id, isDeleted: false, qty: { $gte: qty } },
            { $inc: { qty: -qty } },
        );

        if (result.modifiedCount !== 1) {
            await restoreStock(deducted);
            throw new Error("INSUFFICIENT_UAE_STOCK");
        }

        deducted.push({ uaeMainStock: id, qty });
    }
};

const toStockLines = (products: { uaeMainStock: unknown; qty: number }[]) =>
    products.map((product) => ({
        uaeMainStock: String(product.uaeMainStock),
        qty: product.qty,
    }));

const hasReceiptsOrReturns = async (billingId: mongoose.Types.ObjectId) => {
    const [receipt, returned] = await Promise.all([
        ReceiptEntryModel.exists({ invoice: billingId, isDeleted: false }),
        UAEStoreStockTransferModel.exists({ invoice: billingId, isDeleted: false }),
    ]);

    return Boolean(receipt || returned);
};

/**
 * Recomputes the derived amounts of an invoice:
 *   net        = invoice total - returns
 *   collected  = paid on the invoice (paidAmount) + receipt entries
 *   refunded   = overpayment each return settled when it was booked
 *                (its refund mode: credit adjustment, cash or bank)
 *   balance    = net - (collected - refunded)   (never below 0)
 *   refund due = collected - net - refunded     (never below 0)
 */
export const refreshBillingTotals = async (
    billingId: mongoose.Types.ObjectId | string,
) => {
    const id = new mongoose.Types.ObjectId(String(billingId));

    const [billing, returns, receipts] = await Promise.all([
        BillingModel.findById(id),
        UAEStoreStockTransferModel.aggregate<{ value: number; at: Date }>([
            { $match: { invoice: id, isDeleted: false } },
            {
                $project: {
                    value: { $sum: "$products.returnValue" },
                    at: "$createdAt",
                },
            },
        ]),
        ReceiptEntryModel.find({ invoice: id, isDeleted: false })
            .select("receivedAmount createdAt")
            .lean<{ receivedAmount: number; createdAt: Date }[]>(),
    ]);

    if (!billing) return null;

    // Replay receipts and returns in booking order: a return settles the
    // overpayment it creates, so only later overpayments stay refund due.
    const events = [
        ...receipts.map((r) => ({ at: r.createdAt, received: r.receivedAmount, returned: 0 })),
        ...returns.map((r) => ({ at: r.at, received: 0, returned: r.value })),
    ].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

    let collected = Number(billing.paidAmount ?? 0);
    let net = billing.invoiceTotal;
    let refunded = 0;

    for (const event of events) {
        collected += event.received;
        if (event.returned > 0) {
            net = Math.max(0, net - event.returned);
            refunded += Math.max(0, collected - refunded - net);
        }
    }

    billing.returnAmount = round2(
        returns.reduce((total, r) => total + r.value, 0),
    );
    billing.receivedAmount = round2(
        receipts.reduce((total, r) => total + r.receivedAmount, 0),
    );
    billing.netAmount = round2(
        Math.max(0, billing.invoiceTotal - billing.returnAmount),
    );
    const totalPaid = round2(
        Number(billing.paidAmount ?? 0) + billing.receivedAmount,
    );
    billing.refundedAmount = round2(refunded);
    const kept = round2(totalPaid - billing.refundedAmount);
    billing.balanceAmount = round2(Math.max(0, billing.netAmount - kept));
    billing.refundDue = round2(Math.max(0, kept - billing.netAmount));
    billing.isPaid = totalPaid > 0 && billing.balanceAmount <= 0;
    billing.paidStatus = billing.isPaid ? "Fully Paid" : "Partial Paid";

    return billing.save();
};

const computeTotals = (products: BillingProduct[]) => {
    const invoiceTotal = round2(
        products.reduce((total, product) => total + product.amount, 0),
    );

    return {
        totalQty: products.reduce((total, product) => total + product.qty, 0),
        invoiceTotal,
    };
};

export const createBillingService = async (
    data: BillingInput,
    createdBy?: mongoose.Types.ObjectId,
) => {
    const customer = await validateCustomer(data.customer);
    const date = parseDate(data.date);
    const products = await prepareProducts(data.products);
    const totals = computeTotals(products);

    await deductStock(toStockLines(products));

    try {
        return await createBilling({
            invoiceNo: await generateInvoiceNo(),
            customer,
            date,
            products,
            ...totals,
            returnAmount: 0,
            netAmount: totals.invoiceTotal,
            receivedAmount: 0,
            balanceAmount: totals.invoiceTotal,
            createdBy,
        });
    } catch (error) {
        await restoreStock(toStockLines(products));
        throw error;
    }
};

export const getAllBillingsService = async (
    page: number,
    limit: number,
    search?: string,
    customer?: string,
) => {
    if (!Number.isInteger(page) || page < 1) {
        throw new Error("PAGINATION_INVALID");
    }

    if (!Number.isInteger(limit) || limit < 1) {
        throw new Error("PAGINATION_INVALID");
    }

    if (customer && !isValidObjectId(customer)) {
        throw new Error("CUSTOMER_ID_INVALID");
    }

    return findAllBillings(page, Math.min(limit, 100), search, customer);
};

export const getBillingByIdService = async (id: string) => {
    if (!isValidObjectId(id)) {
        throw new Error("BILLING_ID_INVALID");
    }

    const billing = await findBillingById(id);

    if (!billing) {
        throw new Error("BILLING_NOT_FOUND");
    }

    return billing;
};

/**
 * Date and customer can always change. Products can only change while the
 * invoice has no receipts or returns; stock is restored and re-deducted.
 */
export const updateBillingService = async (
    id: string,
    data: Partial<BillingInput>,
    updatedBy?: mongoose.Types.ObjectId,
) => {
    if (!isValidObjectId(id)) {
        throw new Error("BILLING_ID_INVALID");
    }

    const existing = await BillingModel.findOne({ _id: id, isDeleted: false });

    if (!existing) {
        throw new Error("BILLING_NOT_FOUND");
    }

    const updates: Record<string, unknown> = {
        updatedBy,
        userUpdatedDate: new Date(),
    };

    if (data.customer !== undefined) {
        updates.customer = await validateCustomer(data.customer);
    }

    if (data.date !== undefined) {
        const date = parseDate(data.date);

        // Receipts already recorded must not end up dated before the invoice.
        const earliestReceipt = await ReceiptEntryModel.findOne({
            invoice: existing._id,
            isDeleted: false,
        })
            .sort({ receiptDate: 1 })
            .select("receiptDate")
            .lean<{ receiptDate: Date }>();

        if (earliestReceipt && dayKey(earliestReceipt.receiptDate) < dayKey(date)) {
            throw new Error("BILLING_DATE_AFTER_RECEIPT");
        }

        updates.date = date;
    }

    if (data.products !== undefined) {
        if (await hasReceiptsOrReturns(existing._id)) {
            throw new Error("BILLING_HAS_RECEIPTS_OR_RETURNS");
        }

        const oldLines = toStockLines(existing.products);

        await restoreStock(oldLines);

        let products: BillingProduct[];

        try {
            products = await prepareProducts(data.products);
            await deductStock(toStockLines(products));
        } catch (error) {
            await deductStock(oldLines);
            throw error;
        }

        const totals = computeTotals(products);

        Object.assign(updates, {
            products,
            ...totals,
            returnAmount: 0,
            netAmount: totals.invoiceTotal,
            receivedAmount: 0,
            balanceAmount: totals.invoiceTotal,
        });
    }

    const updatedBilling = await updateBillingById(id, updates);

    if (!updatedBilling) {
        throw new Error("BILLING_NOT_FOUND");
    }

    // A new total must still count what was already paid on the invoice.
    if (data.products !== undefined) {
        await refreshBillingTotals(id);
        return findBillingById(id);
    }

    return updatedBilling;
};

export const deleteBillingService = async (
    id: string,
    deletedBy?: mongoose.Types.ObjectId,
) => {
    if (!isValidObjectId(id)) {
        throw new Error("BILLING_ID_INVALID");
    }

    const existing = await BillingModel.findOne({ _id: id, isDeleted: false });

    if (!existing) {
        throw new Error("BILLING_NOT_FOUND");
    }

    if (await hasReceiptsOrReturns(existing._id)) {
        throw new Error("BILLING_HAS_RECEIPTS_OR_RETURNS");
    }

    const billing = await softDeleteBillingById(id, deletedBy);

    if (!billing) {
        throw new Error("BILLING_NOT_FOUND");
    }

    // Billed qty goes back to UAE_MAIN STORE
    await restoreStock(toStockLines(existing.products));

    return billing;
};
interface UpdateBillingPaymentInput {
    paidAmount: number;
    paidStatus: "Fully Paid" | "Partial Paid";

}

export const updateBillingPaymentStatusService = async (
    billingId: string,
    paymentData: UpdateBillingPaymentInput,
) => {
    if (!mongoose.Types.ObjectId.isValid(billingId)) {
        throw new Error("BILLING_ID_INVALID");
    }

    const enteredAmount = Number(paymentData.paidAmount);

    if (!Number.isFinite(enteredAmount) || enteredAmount <= 0) {
        throw new Error("PAYMENT_AMOUNT_INVALID");
    }

    const billing = await findBillingById(billingId);

    if (!billing) {
        throw new Error("BILLING_NOT_FOUND");
    }

    const currentBalance = Number(billing.balanceAmount ?? 0);
    const currentPaidAmount = Number(billing.paidAmount ?? 0);

    if (enteredAmount > currentBalance) {
        throw new Error("PAYMENT_AMOUNT_EXCEEDS_BALANCE");
    }

    const round2 = (value: number) =>
        Math.round((value + Number.EPSILON) * 100) / 100;

    const newPaidAmount = round2(currentPaidAmount + enteredAmount);
    const newBalanceAmount = round2(currentBalance - enteredAmount);

    const expectedStatus =
        newBalanceAmount === 0 ? "Fully Paid" : "Partial Paid";

    if (paymentData.paidStatus !== expectedStatus) {
        throw new Error("BILLING_PAYMENT_STATUS_INVALID");
    }

    const isPaid = expectedStatus === "Fully Paid";

    const updatedBilling = await updateBillingPaymentStatus(
        billingId,
        currentBalance,
        newPaidAmount,
        newBalanceAmount,
        isPaid,
    );

    if (!updatedBilling) {
        throw new Error("BILLING_BALANCE_CHANGED");
    }

    await refreshBillingTotals(billingId);

    return findBillingById(billingId);
};