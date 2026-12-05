
import mongoose from "mongoose";
import PettyCash from "../../models/pettyCashModel.js";
import CreditNote from "../../models/creditNoteModel.js";
import DailyExpense from "../../models/dailyExpenseModel.js";

const validateMonthYear = (
    month: number,
    year: number,
) => {
    if (!Number.isInteger(month) || month < 1 || month > 12) {
        throw new Error("Invalid month");
    }

    if (!Number.isInteger(year) || year < 1900) {
        throw new Error("Invalid year");
    }
};

const getMonthDates = (
    month: number,
    year: number,
) => {
    return {
        startDate: new Date(year, month - 1, 1),
        endDate: new Date(year, month, 1),
    };
};

const getPreviousMonth = (
    month: number,
    year: number,
) => {
    const previousDate = new Date(year, month - 2, 1);

    return {
        month: previousDate.getMonth() + 1,
        year: previousDate.getFullYear(),
    };
};

export const updatePettyCashBalance = async (
    month: number,
    year: number,
    initialOpeningBalance?: number,
) => {
    validateMonthYear(month, year);

    const { startDate, endDate } = getMonthDates(month, year);

    const previous = getPreviousMonth(month, year);

    const [
        previousPettyCash,
        existingPettyCash,
        creditNoteResult,
        dailyExpenseResult,
    ] = await Promise.all([
        PettyCash.findOne({
            month: previous.month,
            year: previous.year,
            isDeleted: false,
        }),

        PettyCash.findOne({
            month,
            year,
            isDeleted: false,
        }),

        CreditNote.aggregate([
            {
                $match: {
                    isDeleted: false,
                    createdAt: {
                        $gte: startDate,
                        $lt: endDate,
                    },
                },
            },
            {
                $group: {
                    _id: null,
                    total: {
                        $sum: "$amount",
                    },
                },
            },
        ]),

        DailyExpense.aggregate([
            {
                $match: {
                    isDeleted: false,
                    date: {
                        $gte: startDate,
                        $lt: endDate,
                    },
                },
            },
            {
                $group: {
                    _id: null,
                    total: {
                        $sum: "$amount",
                    },
                },
            },
        ]),
    ]);

    // Previous month's closing balance takes priority.
    // Otherwise preserve the existing opening balance.
    // For the first initialization, use the supplied amount.
    const openingBalance =
        previousPettyCash?.balanceAfterExpenses ??
        existingPettyCash?.openingBalance ??
        initialOpeningBalance ??
        0;

    const totalCreditNotes =
        creditNoteResult[0]?.total ?? 0;

    const totalDailyExpenses =
        dailyExpenseResult[0]?.total ?? 0;

    const pettyCashBalance =
        openingBalance + totalCreditNotes;

    const balanceAfterExpenses =
        pettyCashBalance - totalDailyExpenses;

    const pettyCash =
        existingPettyCash ??
        new PettyCash({
            month,
            year,
        });

    pettyCash.openingBalance = openingBalance;
    pettyCash.totalFundsAdded = totalCreditNotes;
    pettyCash.totalExpenses = totalDailyExpenses;
    pettyCash.pettyCashBalance = pettyCashBalance;
    pettyCash.balanceAfterExpenses = balanceAfterExpenses;

    await pettyCash.save();

   

    return pettyCash;
};

export const createOpeningPettyCash = async (
    openingBalance: number,
    createdBy?: mongoose.Types.ObjectId,
) => {
    if (!Number.isFinite(openingBalance) || openingBalance < 0) {
        throw new Error(
            "Opening balance must be a non-negative number",
        );
    }

    const currentDate = new Date();

    const month = currentDate.getMonth() + 1;
    const year = currentDate.getFullYear();

    const existingPettyCash = await PettyCash.findOne({
        month,
        year,
        isDeleted: false,
    });

    if (existingPettyCash) {
        if (createdBy) {
            existingPettyCash.updatedBy = createdBy;
            await existingPettyCash.save();
        }
    }

    return updatePettyCashBalance(
        month,
        year,
        openingBalance,
    );
};

export const getPettyCashBalance = async () => {
    const currentDate = new Date();

    const month = currentDate.getMonth() + 1;
    const year = currentDate.getFullYear();

    return updatePettyCashBalance(month, year);
};

export const recalculatePettyCashFromMonth = async (
    month: number,
    year: number,
) => {
    validateMonthYear(month, year);

    const latestPettyCash = await PettyCash.findOne({
        isDeleted: false,
    }).sort({
        year: -1,
        month: -1,
    });

    const currentDate = new Date();

    let endYear = currentDate.getFullYear();
    let endMonth = currentDate.getMonth() + 1;

    if (latestPettyCash) {
        if (
            latestPettyCash.year > endYear ||
            (
                latestPettyCash.year === endYear &&
                latestPettyCash.month > endMonth
            )
        ) {
            endYear = latestPettyCash.year;
            endMonth = latestPettyCash.month;
        }
    }

    let currentMonth = month;
    let currentYear = year;

    while (
        currentYear < endYear ||
        (
            currentYear === endYear &&
            currentMonth <= endMonth
        )
    ) {
        await updatePettyCashBalance(
            currentMonth,
            currentYear,
        );

        currentMonth++;

        if (currentMonth > 12) {
            currentMonth = 1;
            currentYear++;
        }
    }
};
