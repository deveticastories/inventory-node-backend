
import mongoose from "mongoose";
import * as paymentEntryRepo from "./paymentEntryRepository";
import PurchaseEntryModel from "../../models/purchaseEntryModel";
import PaymentEntryModel from "../../models/paymentEntryModel";
import PurchaseQualityCheckModel from "../../models/purchaseQualityCheckModel";
import { round2 } from "../../utils/errorStatus";
import { dayKey } from "../../utils/date";

const generatePaymentVoucherNo = async (): Promise<string> => {
    const lastEntry = await PaymentEntryModel.findOne({
        paymentVoucherNo: { $regex: /^PAY-\d+$/ },
    })
        .sort({ createdAt: -1 })
        .select("paymentVoucherNo")
        .lean();

    const lastNumber = lastEntry
        ? parseInt(lastEntry.paymentVoucherNo.replace("PAY-", ""), 10)
        : 0;

    return `PAY-${String(lastNumber + 1).padStart(4, "0")}`;
};

export interface CreatePaymentEntryInput {
    purchaseInvoice: string;
    paidAmount: number;
    /** Discount deducted from the payable before paying; defaults to 0. */
    discount?: number;
    /** Date the vendor was paid (YYYY-MM-DD); defaults to now. */
    paymentDate?: string;
}

export const createPaymentEntry = async (
    paymentData: CreatePaymentEntryInput,
    createdBy: mongoose.Types.ObjectId,
) => {
    if (!mongoose.isValidObjectId(paymentData.purchaseInvoice)) {
        throw new Error("PURCHASE_ENTRY_ID_INVALID");
    }

    if (
        !Number.isFinite(paymentData.paidAmount) ||
        paymentData.paidAmount <= 0
    ) {
        throw new Error("PAYMENT_AMOUNT_INVALID");
    }

    const discount = round2(Number(paymentData.discount ?? 0));

    if (!Number.isFinite(discount) || discount < 0) {
        throw new Error("PAYMENT_DISCOUNT_INVALID");
    }

    const paymentDate = paymentData.paymentDate
        ? new Date(paymentData.paymentDate)
        : new Date();

    if (Number.isNaN(paymentDate.getTime())) {
        throw new Error("PAYMENT_DATE_INVALID");
    }

    const purchaseEntry = await PurchaseEntryModel.findOne({
        _id: new mongoose.Types.ObjectId(paymentData.purchaseInvoice),
        isDeleted: false,
    }).lean();

    if (!purchaseEntry) {
        throw new Error("PURCHASE_ENTRY_NOT_FOUND");
    }

    if (dayKey(paymentDate) < dayKey(purchaseEntry.purchaseDate)) {
        throw new Error("PAYMENT_DATE_BEFORE_INVOICE");
    }

    const previousPayments = await PaymentEntryModel.aggregate([
        {
            $match: {
                purchaseInvoice: new mongoose.Types.ObjectId(
                    paymentData.purchaseInvoice,
                ),
                isDeleted: false,
            },
        },
        {
            $group: {
                _id: null,
                totalPaid: { $sum: "$paidAmount" },
                totalDiscount: { $sum: "$discount" },
            },
        },
    ]);

    // Vendors are paid only against QC-approved invoices; the payable is
    // the GST-adjusted approved value posted by the quality check.
    const qualityCheck = await PurchaseQualityCheckModel.findOne({
        purchaseEntry: purchaseEntry._id,
        isDeleted: false,
    })
        .select("payableAfterQC")
        .lean<{ payableAfterQC: number }>();

    if (purchaseEntry.qcStatus !== "Done" || !qualityCheck) {
        throw new Error("PURCHASE_QC_PENDING");
    }

    const totalPaid = previousPayments[0]?.totalPaid ?? 0;
    const totalDiscount = previousPayments[0]?.totalDiscount ?? 0;
    const currentBalance = round2(
        Math.max(0, qualityCheck.payableAfterQC - totalPaid - totalDiscount),
    );

    if (discount > currentBalance + 0.005) {
        throw new Error("PAYMENT_DISCOUNT_EXCEEDS_BALANCE");
    }

    const payableAfterDiscount = round2(Math.max(0, currentBalance - discount));

    if (paymentData.paidAmount > payableAfterDiscount + 0.005) {
        throw new Error("PAYMENT_EXCEEDS_BALANCE");
    }

    const paymentVoucherNo = await generatePaymentVoucherNo();
    const balanceAmount = round2(
        Math.max(0, payableAfterDiscount - paymentData.paidAmount),
    );

    const paymentEntry = await paymentEntryRepo.createPaymentEntry({
        paymentVoucherNo,
        purchaseInvoice: new mongoose.Types.ObjectId(
            paymentData.purchaseInvoice,
        ),
        vendor: purchaseEntry.vendor,
        paymentDate,
        payableAmount: currentBalance,
        discount,
        paidAmount: paymentData.paidAmount,
        balanceAmount,
        createdBy,
    });

    return paymentEntry;
};

export type PaymentListFilter = "all" | "paid" | "outstanding";

export const getAllPaymentEntries = async (
    page: number,
    limit: number,
    status: PaymentListFilter = "all",
    sortBy: "date" | "vendor" = "date",
) => {
    return paymentEntryRepo.getAllPaymentEntries(page, limit, status, sortBy);
};

/** QC-approved purchase invoices that still have a balance to pay. */
export const getPayableInvoices = async () => {
    return paymentEntryRepo.findPayableInvoices();
};

export const getPaymentEntryById = async (id: string) => {
    if (!mongoose.isValidObjectId(id)) {
        throw new Error("PAYMENT_ENTRY_ID_INVALID");
    }

    return paymentEntryRepo.findPaymentEntryById(id);
};

export const getPaymentEntriesByPurchaseEntry = async (
    purchaseInvoice: string,
) => {
    if (!mongoose.isValidObjectId(purchaseInvoice)) {
        throw new Error("PURCHASE_ENTRY_ID_INVALID");
    }

    return paymentEntryRepo.findPaymentEntryByPurchaseEntry(
        purchaseInvoice,
    );
};

export interface EditPaymentEntryInput {
    paidAmount?: number;
    paymentDate?: string;
}

/**
 * Paid amount and date can be edited; the invoice cannot. Payable/balance
 * snapshots of every voucher on the invoice are recalculated afterwards.
 */
export const editPaymentEntry = async (
    id: string,
    updateData: EditPaymentEntryInput & { purchaseInvoice?: string },
) => {
    if (!mongoose.isValidObjectId(id)) {
        throw new Error("PAYMENT_ENTRY_ID_INVALID");
    }

    const existingEntry = await PaymentEntryModel.findOne({
        _id: new mongoose.Types.ObjectId(id),
        isDeleted: false,
    }).lean();

    if (!existingEntry) {
        return null;
    }

    if (updateData.purchaseInvoice !== undefined) {
        throw new Error("PAYMENT_ENTRY_EDIT_NOT_ALLOWED");
    }

    const update: { paidAmount?: number; paymentDate?: Date } = {};

    if (updateData.paymentDate !== undefined) {
        const paymentDate = new Date(updateData.paymentDate);

        if (Number.isNaN(paymentDate.getTime())) {
            throw new Error("PAYMENT_DATE_INVALID");
        }

        const purchase = await PurchaseEntryModel.findById(existingEntry.purchaseInvoice)
            .select("purchaseDate")
            .lean<{ purchaseDate: Date }>();

        if (purchase && dayKey(paymentDate) < dayKey(purchase.purchaseDate)) {
            throw new Error("PAYMENT_DATE_BEFORE_INVOICE");
        }

        update.paymentDate = paymentDate;
    }

    if (updateData.paidAmount !== undefined) {
        const paidAmount = Number(updateData.paidAmount);

        if (!Number.isFinite(paidAmount) || paidAmount <= 0) {
            throw new Error("PAYMENT_AMOUNT_INVALID");
        }

        const qualityCheck = await PurchaseQualityCheckModel.findOne({
            purchaseEntry: existingEntry.purchaseInvoice,
            isDeleted: false,
        })
            .select("payableAfterQC")
            .lean<{ payableAfterQC: number }>();

        const otherPayments = await PaymentEntryModel.aggregate([
            {
                $match: {
                    purchaseInvoice: existingEntry.purchaseInvoice,
                    _id: { $ne: existingEntry._id },
                    isDeleted: false,
                },
            },
            {
                $group: {
                    _id: null,
                    totalPaid: { $sum: "$paidAmount" },
                    totalDiscount: { $sum: "$discount" },
                },
            },
        ]);

        // Discounts (this voucher's and the others') stay deducted
        const maxAmount = round2(
            Math.max(
                0,
                (qualityCheck?.payableAfterQC ?? 0) -
                    (otherPayments[0]?.totalPaid ?? 0) -
                    (otherPayments[0]?.totalDiscount ?? 0) -
                    (existingEntry.discount ?? 0),
            ),
        );

        if (paidAmount > maxAmount + 0.005) {
            throw new Error("PAYMENT_EXCEEDS_BALANCE");
        }

        update.paidAmount = round2(paidAmount);
    }

    const updated = await paymentEntryRepo.updatePaymentEntryById(id, update);

    if (update.paidAmount !== undefined) {
        await recalculateInvoiceSnapshots(existingEntry.purchaseInvoice);
        return paymentEntryRepo.findPaymentEntryById(id);
    }

    return updated;
};

/** Re-walk the invoice's vouchers in creation order and refresh payable/balance. */
const recalculateInvoiceSnapshots = async (
    purchaseInvoice: mongoose.Types.ObjectId,
) => {
    const qualityCheck = await PurchaseQualityCheckModel.findOne({
        purchaseEntry: purchaseInvoice,
        isDeleted: false,
    })
        .select("payableAfterQC")
        .lean<{ payableAfterQC: number }>();

    const entries = await PaymentEntryModel.find({
        purchaseInvoice,
        isDeleted: false,
    })
        .sort({ createdAt: 1 })
        .select("paidAmount discount")
        .lean();

    let balance = round2(qualityCheck?.payableAfterQC ?? 0);

    await PaymentEntryModel.bulkWrite(
        entries.map((entry) => {
            const payableAmount = balance;
            balance = round2(
                Math.max(0, balance - (entry.discount ?? 0) - entry.paidAmount),
            );

            return {
                updateOne: {
                    filter: { _id: entry._id },
                    update: {
                        $set: { payableAmount, balanceAmount: balance },
                    },
                },
            };
        }),
    );
};

export const deletePaymentEntry = async (
    id: string,
    deletedBy: mongoose.Types.ObjectId,
) => {
    if (!mongoose.isValidObjectId(id)) {
        throw new Error("PAYMENT_ENTRY_ID_INVALID");
    }

    return paymentEntryRepo.deletePaymentEntry(id, deletedBy);
};
