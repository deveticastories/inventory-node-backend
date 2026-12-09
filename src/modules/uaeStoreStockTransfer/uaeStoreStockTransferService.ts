import mongoose from "mongoose";
import * as uaeStoreStockTransferRepo from "./uaeStoreStockTransferRepository";
import BillingModel from "../../models/billingModel";
import UAEMainStockModel from "../../models/uaeMainStockModel";
import UAEStoreStockTransferModel, { UAE_REFUND_MODES } from "../../models/uaeStoreStockTransferModel";
import { refreshBillingTotals } from "../billing/billingService";
import {
    getPaginationParams,
    getPaginationMeta,
} from "../../utils/pagination";
import { paginatedResponse } from "../../utils/response";
import { round2 } from "../../utils/errorStatus";
import { dayKey, todayKey } from "../../utils/date";

type UAESort = "date" | "style" | "product";

const RETURN_REASONS = ["Damage", "Size issue", "Other"];

const toSort = (sortBy?: string): UAESort =>
    sortBy === "style" || sortBy === "product" ? sortBy : "date";

const matches = (search: string | undefined, ...values: string[]) => {
    const query = search?.trim().toLowerCase();

    return !query || values.some((value) => value.toLowerCase().includes(query));
};

const sortRows = <T extends { styleNo: string; productName: string }>(
    rows: T[],
    sortBy: UAESort,
    getDate: (row: T) => Date,
) =>
    [...rows].sort((a, b) => {
        if (sortBy === "style") return a.styleNo.localeCompare(b.styleNo);
        if (sortBy === "product") return a.productName.localeCompare(b.productName);
        return new Date(getDate(b)).getTime() - new Date(getDate(a)).getTime();
    });

/** UAE_MAIN STORE stock rows with stock volume and value (at cost). */
export const getUAEMainStockService = async (
    search?: string,
    sortBy?: string,
) => {
    const stock = (await uaeStoreStockTransferRepo.findUAEMainStock()).filter(
        (row: any) => matches(search, row.styleNo, row.productName),
    );

    const data = sortRows(stock as any[], toSort(sortBy), (row) => row.transitDate);

    return {
        summary: {
            stockVolume: data.reduce((total, row) => total + row.qty, 0),
            stockValue: round2(
                data.reduce((total, row) => total + row.qty * row.costAED, 0),
            ),
        },
        data,
    };
};

/** Qty already returned per billing product of an invoice. */
const getReturnedQtyByBillingProduct = async (invoiceId: mongoose.Types.ObjectId) => {
    const returns = await UAEStoreStockTransferModel.find({
        invoice: invoiceId,
        isDeleted: false,
    })
        .select("products.billingProduct products.returnedQty")
        .lean();

    const returned = new Map<string, number>();

    for (const record of returns as any[]) {
        for (const product of record.products) {
            const key = product.billingProduct.toString();
            returned.set(key, (returned.get(key) ?? 0) + product.returnedQty);
        }
    }

    return returned;
};

const getInvoice = async (invoiceId: unknown) => {
    if (
        typeof invoiceId !== "string" ||
        !mongoose.Types.ObjectId.isValid(invoiceId)
    ) {
        throw new Error("BILLING_INVOICE_ID_INVALID");
    }

    const invoice = await BillingModel.findOne({
        _id: invoiceId,
        isDeleted: false,
    });

    if (!invoice) {
        throw new Error("BILLING_INVOICE_NOT_FOUND");
    }

    return invoice;
};

interface ReturnableLine {
    billingProduct: mongoose.Types.ObjectId;
    uaeMainStock: mongoose.Types.ObjectId;
    styleNo: string;
    productName: string;
    invoicedQty: number;
    returnedQty: number;
    returnableQty: number;
    unitPrice: number;
}

/** Lines of an invoice with how much can still be returned. */
export const getReturnableProductsService = async (invoiceId: string) => {
    const invoice = await getInvoice(invoiceId);
    const returned = await getReturnedQtyByBillingProduct(invoice._id);

    return {
        invoice: {
            _id: invoice._id,
            invoiceNo: invoice.invoiceNo,
            date: invoice.date,
            customer: invoice.customer,
        },
        products: (invoice.products as any[]).map((product): ReturnableLine => {
            const returnedQty = returned.get(product._id.toString()) ?? 0;

            return {
                billingProduct: product._id,
                uaeMainStock: product.uaeMainStock,
                styleNo: product.styleNo,
                productName: product.productName,
                invoicedQty: product.qty,
                returnedQty,
                returnableQty: Math.max(0, product.qty - returnedQty),
                unitPrice: product.unitPrice,
            };
        }),
    };
};

const generateReturnNo = async () => {
    const latest = await uaeStoreStockTransferRepo.findLatestReturnNo();
    const lastNumber = latest ? Number(latest.replace("RET-", "")) : 0;

    return `RET-${String(lastNumber + 1).padStart(4, "0")}`;
};

interface CreateReturnInput {
    invoice: string;
    returnType: string;
    reason: string;
    refundMode?: string;
    remarks?: string;
    returnDate?: string | Date;
    products?: { billingProduct: string; qty: number }[];
    fromStore?: string;
    toStore?: string;
}

/**
 * Books a customer return into UAE_RETURN STORE.
 * Fully   - every line is returned with its full returnable qty.
 * Partial - only the given lines / qty (each <= returnable qty).
 * The invoice's return amount, net amount and balance are updated.
 */
export const createUAEStoreStockTransferService = async (
    data: CreateReturnInput,
    createdBy?: mongoose.Types.ObjectId,
) => {
    const returnType =
        data.returnType === "Partially" ? "Partial" : data.returnType;

    if (returnType !== "Fully" && returnType !== "Partial") {
        throw new Error("RETURN_TYPE_INVALID");
    }

    if (!RETURN_REASONS.includes(data.reason)) {
        throw new Error("RETURN_REASON_INVALID");
    }

    const refundMode = data.refundMode ?? "Credit Adjustment";

    if (!(UAE_REFUND_MODES as readonly string[]).includes(refundMode)) {
        throw new Error("RETURN_REFUND_MODE_INVALID");
    }

    if (data.remarks !== undefined && typeof data.remarks !== "string") {
        throw new Error("RETURN_REMARKS_INVALID");
    }

    const remarks = data.remarks?.trim() || undefined;

    if (remarks && remarks.length > 500) {
        throw new Error("RETURN_REMARKS_TOO_LONG");
    }

    const returnDate = data.returnDate ? new Date(data.returnDate) : new Date();

    if (Number.isNaN(returnDate.getTime())) {
        throw new Error("RETURN_DATE_INVALID");
    }

    for (const store of [data.fromStore, data.toStore]) {
        if (store !== undefined && !mongoose.Types.ObjectId.isValid(store)) {
            throw new Error("STORE_ID_INVALID");
        }
    }

    const { invoice, products: returnable } =
        await getReturnableProductsService(data.invoice);

    let picks: { line: ReturnableLine; qty: number }[];

    if (returnType === "Fully") {
        picks = returnable
            .filter((line) => line.returnableQty > 0)
            .map((line) => ({ line, qty: line.returnableQty }));
    } else {
        if (!Array.isArray(data.products) || data.products.length === 0) {
            throw new Error("RETURN_PRODUCTS_REQUIRED");
        }

        const seen = new Set<string>();

        picks = data.products
            .filter((product) => Number(product?.qty) > 0)
            .map((product) => {
                const key = String(product.billingProduct);

                if (seen.has(key)) {
                    throw new Error("DUPLICATE_RETURN_PRODUCT");
                }

                seen.add(key);

                const line = returnable.find(
                    (row) => row.billingProduct.toString() === key,
                );

                if (!line) {
                    throw new Error("RETURN_PRODUCT_NOT_FOUND");
                }

                if (!Number.isInteger(product.qty) || product.qty > line.returnableQty) {
                    throw new Error("RETURN_QTY_EXCEEDS_RETURNABLE");
                }

                return { line, qty: product.qty };
            });
    }

    if (picks.length === 0) {
        throw new Error("RETURN_PRODUCTS_REQUIRED");
    }

    const stockRows = await UAEMainStockModel.find({
        _id: { $in: picks.map((pick) => pick.line.uaeMainStock) },
    })
        .select("costAED")
        .lean<{ _id: mongoose.Types.ObjectId; costAED: number }[]>();

    const costById = new Map(
        stockRows.map((row) => [row._id.toString(), row.costAED]),
    );

    const record = await uaeStoreStockTransferRepo.createUAEStoreStockTransfer({
        returnNo: await generateReturnNo(),
        invoice: invoice._id,
        invoiceNo: invoice.invoiceNo,
        returnType,
        reason: data.reason,
        refundMode,
        remarks,
        returnDate,
        fromStore: data.fromStore,
        toStore: data.toStore,
        products: picks.map(({ line, qty }) => ({
            billingProduct: line.billingProduct,
            uaeMainStock: line.uaeMainStock,
            styleNo: line.styleNo,
            productName: line.productName,
            returnedQty: qty,
            unitPrice: line.unitPrice,
            costAED: costById.get(line.uaeMainStock.toString()) ?? 0,
            returnValue: round2(qty * line.unitPrice),
            inStore: qty,
        })),
        createdBy,
    });

    await refreshBillingTotals(invoice._id);

    return record;
};

/** UAE_RETURN STORE rows (one per returned style). */
export const getReturnStoreStockService = async (
    search?: string,
    sortBy?: string,
) => {
    const returns = await uaeStoreStockTransferRepo.findActiveReturns();

    const rows = (returns as any[]).flatMap((record) =>
        record.products.map((product: any) => ({
            _id: product._id,
            returnId: record._id,
            returnNo: record.returnNo,
            invoice: record.invoice?._id ?? record.invoice,
            invoiceNo: record.invoiceNo,
            styleNo: product.styleNo,
            productName: product.productName,
            returnedQty: product.returnedQty,
            reason: record.reason,
            returnType: record.returnType,
            unitPrice: product.unitPrice,
            invoiceValue: record.invoice?.invoiceTotal ?? 0,
            updatedInvoiceValue: record.invoice?.netAmount ?? 0,
            inStore: product.inStore,
            returnDate: record.returnDate,
        })),
    );

    const data = sortRows(
        rows.filter((row) => matches(search, row.styleNo, row.productName)),
        toSort(sortBy),
        (row) => row.returnDate,
    );

    return {
        summary: {
            stockVolume: data.reduce((total, row) => total + row.inStore, 0),
            stockValue: round2(
                data.reduce((total, row) => total + row.inStore * row.unitPrice, 0),
            ),
        },
        data,
    };
};

/** Moves non-damaged returned stock back to UAE_MAIN STORE. */
export const moveReturnToMainStoreService = async (
    data: { returnId: string; returnProduct: string; qty: number },
    updatedBy?: mongoose.Types.ObjectId,
) => {
    if (
        !mongoose.Types.ObjectId.isValid(data.returnId) ||
        !mongoose.Types.ObjectId.isValid(data.returnProduct)
    ) {
        throw new Error("UAE_RETURN_ID_INVALID");
    }

    const record = await UAEStoreStockTransferModel.findOne({
        _id: data.returnId,
        isDeleted: false,
    });

    if (!record) {
        throw new Error("UAE_RETURN_NOT_FOUND");
    }

    if (record.reason === "Damage") {
        throw new Error("DAMAGED_RETURN_CANNOT_MOVE");
    }

    const product = record.products.id(data.returnProduct);

    if (!product) {
        throw new Error("RETURN_PRODUCT_NOT_FOUND");
    }

    if (!Number.isInteger(data.qty) || data.qty <= 0 || data.qty > product.inStore) {
        throw new Error("RETURN_MOVE_QTY_INVALID");
    }

    product.inStore -= data.qty;
    record.updatedBy = updatedBy;
    record.userUpdatedDate = new Date();
    await record.save();

    const mainStock = await UAEMainStockModel.findOneAndUpdate(
        { styleNo: product.styleNo, isDeleted: false },
        { $inc: { qty: data.qty }, $set: { updatedBy } },
        { new: true },
    );

    if (mainStock) return mainStock;

    return UAEMainStockModel.create({
        styleNo: product.styleNo,
        productName: product.productName,
        qty: data.qty,
        costAED: product.costAED,
        sellingPriceAED: product.unitPrice,
        transitDate: new Date(),
        createdBy: updatedBy,
    });
};

export const getAllUAEStoreStockTransfersService = async (
    query: { page?: unknown; limit?: unknown },
    invoice?: string,
) => {
    const { page, limit } = getPaginationParams(query);

    if (invoice && !mongoose.Types.ObjectId.isValid(invoice)) {
        throw new Error("BILLING_INVOICE_ID_INVALID");
    }

    const { data, totalRecords } =
        await uaeStoreStockTransferRepo.findAllUAEStoreStockTransfers(
            page,
            limit,
            invoice,
        );

    return paginatedResponse(
        data,
        getPaginationMeta(page, limit, totalRecords),
    );
};

export const getUAEStoreStockTransferByIdService = async (id: string) => {
    if (!mongoose.Types.ObjectId.isValid(id)) {
        throw new Error("UAE_RETURN_ID_INVALID");
    }

    const transfer =
        await uaeStoreStockTransferRepo.findUAEStoreStockTransferById(id);

    if (!transfer) {
        throw new Error("UAE_RETURN_NOT_FOUND");
    }

    return transfer;
};

interface UpdateReturnInput {
    reason?: string;
    refundMode?: string;
    remarks?: string;
    returnDate?: string | Date;
    /** Return lines by their id with the corrected returned qty. */
    products?: { _id: string; qty: number }[];
}

/**
 * Edits a booked return: reason, refund mode, remarks, return date and the
 * returned qty of its lines. A line can't drop below what was already moved
 * to UAE_MAIN STORE nor exceed what is still returnable on the invoice; the
 * invoice's return, net and balance amounts are recomputed afterwards.
 */
export const updateUAEStoreStockTransferService = async (
    id: string,
    data: UpdateReturnInput,
    updatedBy?: mongoose.Types.ObjectId,
) => {
    if (!mongoose.Types.ObjectId.isValid(id)) {
        throw new Error("UAE_RETURN_ID_INVALID");
    }

    const record = await UAEStoreStockTransferModel.findOne({ _id: id, isDeleted: false });

    if (!record) {
        throw new Error("UAE_RETURN_NOT_FOUND");
    }

    const invoice = await getInvoice(record.invoice.toString());
    const moved = (product: { returnedQty: number; inStore: number }) =>
        product.returnedQty - product.inStore;

    if (data.reason !== undefined) {
        if (!RETURN_REASONS.includes(data.reason)) {
            throw new Error("RETURN_REASON_INVALID");
        }

        // Damaged stock never goes back to main, so a return already partly moved can't become "Damage".
        if (
            data.reason === "Damage" &&
            record.reason !== "Damage" &&
            record.products.some((product: { returnedQty: number; inStore: number }) => moved(product) > 0)
        ) {
            throw new Error("RETURN_ALREADY_MOVED_CANNOT_BE_DAMAGE");
        }

        record.reason = data.reason as typeof record.reason;
    }

    if (data.refundMode !== undefined) {
        if (!(UAE_REFUND_MODES as readonly string[]).includes(data.refundMode)) {
            throw new Error("RETURN_REFUND_MODE_INVALID");
        }

        record.refundMode = data.refundMode as typeof record.refundMode;
    }

    if (data.remarks !== undefined) {
        if (typeof data.remarks !== "string") {
            throw new Error("RETURN_REMARKS_INVALID");
        }

        const remarks = data.remarks.trim();

        if (remarks.length > 500) {
            throw new Error("RETURN_REMARKS_TOO_LONG");
        }

        record.remarks = remarks || undefined;
    }

    if (data.returnDate !== undefined) {
        const returnDate = new Date(data.returnDate);

        if (Number.isNaN(returnDate.getTime())) {
            throw new Error("RETURN_DATE_INVALID");
        }

        if (dayKey(returnDate) < dayKey(invoice.date)) {
            throw new Error("RETURN_DATE_BEFORE_INVOICE");
        }

        if (dayKey(returnDate) > todayKey()) {
            throw new Error("RETURN_DATE_IN_FUTURE");
        }

        record.returnDate = returnDate;
    }

    if (data.products !== undefined) {
        if (!Array.isArray(data.products)) {
            throw new Error("RETURN_PRODUCTS_REQUIRED");
        }

        const returned = await getReturnedQtyByBillingProduct(invoice._id);
        // This return's qty per invoice line as stored, before the edit.
        const originalQty = new Map<string, number>();
        for (const product of record.products) {
            const key = product.billingProduct.toString();
            originalQty.set(key, (originalQty.get(key) ?? 0) + product.returnedQty);
        }
        const seen = new Set<string>();

        for (const change of data.products) {
            const key = String(change?._id);

            if (seen.has(key)) {
                throw new Error("DUPLICATE_RETURN_PRODUCT");
            }

            seen.add(key);

            const product = record.products.id(key);

            if (!product) {
                throw new Error("RETURN_PRODUCT_NOT_FOUND");
            }

            const qty = change.qty;

            if (!Number.isInteger(qty) || qty < 1) {
                throw new Error("RETURN_QTY_INVALID");
            }

            if (qty < moved(product)) {
                throw new Error("RETURN_QTY_BELOW_MOVED_TO_MAIN");
            }

            const line = (invoice.products as any[]).find(
                (row) => row._id.toString() === product.billingProduct.toString(),
            );
            // Invoiced qty minus what every other return already took back for this line.
            const others =
                (returned.get(product.billingProduct.toString()) ?? 0) -
                (originalQty.get(product.billingProduct.toString()) ?? 0);
            const max = Math.max(0, (line?.qty ?? product.returnedQty) - others);

            if (qty > max) {
                throw new Error("RETURN_QTY_EXCEEDS_RETURNABLE");
            }

            product.inStore += qty - product.returnedQty;
            product.returnedQty = qty;
            product.returnValue = round2(qty * product.unitPrice);
        }

        // Fully = after the edit, every invoice line is completely returned.
        const mine = new Map<string, number>();
        for (const product of record.products) {
            const key = product.billingProduct.toString();
            mine.set(key, (mine.get(key) ?? 0) + product.returnedQty);
        }
        const fully = (invoice.products as any[]).every((line) => {
            const key = line._id.toString();
            const others = (returned.get(key) ?? 0) - (originalQty.get(key) ?? 0);
            return others + (mine.get(key) ?? 0) >= line.qty;
        });
        record.returnType = fully ? "Fully" : "Partial";
    }

    record.updatedBy = updatedBy;
    record.userUpdatedDate = new Date();
    await record.save();
    await refreshBillingTotals(invoice._id);

    return record;
};

/** A return can only be cancelled while none of it was moved back to main. */
export const deleteUAEStoreStockTransferService = async (
    id: string,
    deletedBy?: mongoose.Types.ObjectId,
) => {
    const existing = await getUAEStoreStockTransferByIdService(id);

    if (
        existing.products.some(
            (product: any) => product.inStore !== product.returnedQty,
        )
    ) {
        throw new Error("UAE_RETURN_ALREADY_MOVED");
    }

    const deleted =
        await uaeStoreStockTransferRepo.softDeleteUAEStoreStockTransferById(
            id,
            deletedBy,
        );

    if (!deleted) {
        throw new Error("UAE_RETURN_NOT_FOUND");
    }

    await refreshBillingTotals(deleted.invoice);

    return deleted;
};
