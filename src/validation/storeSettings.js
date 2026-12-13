import { z } from 'zod';

const text = (max) => z.string().trim().min(1).max(max);
const timezone = z
  .string()
  .max(100)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return /^[a-zA-Z][a-zA-Z0-9_+/-]*$/.test(value);
    } catch {
      return false;
    }
  }, 'Provide a recognized IANA time zone');
const code = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const nonNegative = z.number().int().nonnegative();
const unique = (items) => new Set(items).size === items.length;
const pin = z.string().regex(/^[1-9][0-9]{5}$/);
const currencies = z.literal('INR');

export const generalSettings = z
  .strictObject({
    expectedRevision: nonNegative.max(Number.MAX_SAFE_INTEGER - 1),
    displayName: text(180).nullable().optional(),
    timezone: timezone.nullable().optional(),
  })
  .refine(
    ({ displayName, timezone }) => displayName !== undefined || timezone !== undefined,
    'Supply a display name or time zone',
  );

const deliveryDays = z
  .strictObject({
    minimum: nonNegative.max(365),
    maximum: nonNegative.max(365),
  })
  .refine(({ minimum, maximum }) => maximum >= minimum, 'Maximum must be at least the minimum');

const pending = (section, proposal) => z.strictObject({ section: z.literal(section), proposal });

export const storeSettingsProposal = z.discriminatedUnion('section', [
  pending(
    'payments',
    z.strictObject({ provider: code, currency: currencies, codRequested: z.boolean() }),
  ),
  pending(
    'shipping',
    z.strictObject({
      currency: currencies,
      zones: z
        .array(
          z.strictObject({
            key: code,
            postalCodes: z.array(pin).min(1).max(100).refine(unique),
            ratePaise: nonNegative,
            deliveryDays,
          }),
        )
        .min(1)
        .max(20)
        .refine((zones) => unique(zones.map(({ key }) => key)), 'Zone keys must be unique'),
    }),
  ),
  pending(
    'taxes',
    z.strictObject({
      registrationId: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/)
        .nullable(),
      priceTreatment: z.enum(['inclusive', 'exclusive']),
      invoicePrefix: z
        .string()
        .regex(/^[a-zA-Z0-9/-]{1,16}$/)
        .nullable(),
    }),
  ),
  pending(
    'notifications',
    z.strictObject({
      provider: code,
      senderEmail: z.email().max(254),
      events: z.array(code).min(1).max(20).refine(unique),
    }),
  ),
  pending(
    'checkout',
    z.strictObject({
      reservationMinutes: z.number().int().positive().max(1440),
    }),
  ),
  pending(
    'policies',
    z.strictObject({
      key: z.enum(['shipping', 'returns', 'privacy', 'terms', 'cancellation', 'refunds']),
      revisionReference: code,
    }),
  ),
]);
