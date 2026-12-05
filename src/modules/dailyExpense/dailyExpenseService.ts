
import mongoose from "mongoose";
import {
    DailyExpenseDocument,
} from "../../models/dailyExpenseModel.js";
import * as dailyExpenseRepository from "./dailyExpenseRepository.js";
import {
    recalculatePettyCashFromMonth,
} from "../pettyCash/pettyCashService.js";

const recalculateFromDate = async (date: Date) => {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
        throw new Error("Invalid expense date");
    }

    await recalculatePettyCashFromMonth(
        date.getMonth() + 1,
        date.getFullYear(),
    );
};

export const createDailyExpense = async (
    expenseData: Partial<DailyExpenseDocument>,
    createdBy: mongoose.Types.ObjectId,
): Promise<DailyExpenseDocument> => {
    const expense = await dailyExpenseRepository.create({
        ...expenseData,
        createdBy,
        updatedBy: createdBy,
    });

    await recalculateFromDate(
        expense.date ?? new Date(),
    );

    return expense;
};

export const updateDailyExpense = async (
    id: string,
    expenseData: Partial<DailyExpenseDocument>,
    updatedBy: mongoose.Types.ObjectId,
): Promise<DailyExpenseDocument> => {
    if (!mongoose.Types.ObjectId.isValid(id)) {
        throw new Error("Invalid daily expense ID");
    }

    const existingExpense =
        await dailyExpenseRepository.findById(id);

    if (!existingExpense) {
        throw new Error("Daily expense not found");
    }

    const expense = await dailyExpenseRepository.updateById(
        id,
        {
            ...expenseData,
            updatedBy,
            userUpdatedDate: new Date(),
        },
    );

    if (!expense) {
        throw new Error("Daily expense not found");
    }

    const oldDate =
        existingExpense.date ?? existingExpense.createdAt ?? new Date();

    const newDate =
        expense.date ?? oldDate;

    const earliestDate =
        oldDate.getTime() <= newDate.getTime()
            ? oldDate
            : newDate;

    await recalculateFromDate(earliestDate);

    return expense;
};

export const updateDailyExpensePacking = async (
    id: string,
    packingData: { packingId: string },
    updatedBy: mongoose.Types.ObjectId,
): Promise<DailyExpenseDocument | null> => {
    if (!mongoose.isValidObjectId(id)) {
        throw new Error("DAILY_EXPENSE_ID_INVALID");
    }

    const expense = await dailyExpenseRepository.findById(id);

    if (!expense) {
        return null;
    }

    if (expense.packingId !== "Open") {
        throw new Error("DAILY_EXPENSE_ALREADY_ASSIGNED");
    }

    const updatedExpense =
        await dailyExpenseRepository.updatePackingId(
            id,
            packingData.packingId,
        );

    if (!updatedExpense) {
        throw new Error("DAILY_EXPENSE_ALREADY_ASSIGNED");
    }

    return dailyExpenseRepository.updateById(id, {
        updatedBy,
        userUpdatedDate: new Date(),
    });
};

export const getDailyExpenseById = async (
    id: string,
): Promise<DailyExpenseDocument | null> => {
    if (!mongoose.Types.ObjectId.isValid(id)) {
        throw new Error("Invalid daily expense ID");
    }

    return dailyExpenseRepository.findById(id);
};

export const getAllDailyExpenses = async (
    page: number,
    limit: number,
) => {
    return dailyExpenseRepository.getAllDailyExpenses(
        page,
        limit,
    );
};

export const deleteDailyExpense = async (
    id: string,
    deletedBy: mongoose.Types.ObjectId,
): Promise<DailyExpenseDocument> => {
    if (!mongoose.Types.ObjectId.isValid(id)) {
        throw new Error("Invalid daily expense ID");
    }

    const existingExpense =
        await dailyExpenseRepository.findById(id);

    if (!existingExpense) {
        throw new Error("Daily expense not found");
    }

    const expense =
        await dailyExpenseRepository.deleteDailyExpense(
            id,
            deletedBy,
        );

    if (!expense) {
        throw new Error("Daily expense not found");
    }

    await recalculateFromDate(
        existingExpense.date ??
        existingExpense.createdAt ??
        new Date(),
    );

    return expense;
};
