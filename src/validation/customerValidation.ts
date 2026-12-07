import { z } from "zod";
import { message } from "../constants/responseMessage";

/** Blank optional fields are treated as not provided. */
const optional = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    schema.optional(),
  );

/** UAE mobiles: +971 then 9 digits starting with 5. India mobiles: +91 then 10 digits starting with 6-9. */
const MOBILE = /^\+(?:9715\d{8}|91[6-9]\d{9})$/;

export const createCustomerValidation = z.object({
  // Repeated spaces collapsed so "Amal  K" and "Amal K" count as the same name.
  name: z.string().trim().min(1, message.CUSTOMER_NAME_REQUIRED).transform((value) => value.replace(/\s+/g, " ")),
  contactNo: optional(z.string().trim().regex(MOBILE, message.CUSTOMER_CONTACT_INVALID)),
  whatsAppNo: optional(z.string().trim().regex(MOBILE, message.CUSTOMER_WHATSAPP_INVALID)),
  address: optional(z.string().trim()),
  email: optional(
    z
      .string()
      .trim()
      .email(message.CUSTOMER_EMAIL_INVALID)
      .transform((value) => value.toLowerCase()),
  ),
});

export const updateCustomerValidation = createCustomerValidation.partial();

export type CreateCustomerInput = z.infer<typeof createCustomerValidation>;
export type UpdateCustomerInput = z.infer<typeof updateCustomerValidation>;