import { z } from "zod";

/** Shared location input: "Allen, TX", "75013", or {city, state, zip}. */
export const locationSchema = z.union([
  z.string().describe('City/state ("Allen, TX") or ZIP code ("75013")'),
  z.object({
    city: z.string().optional(),
    state: z.string().optional(),
    zip: z.string().optional(),
  }),
]);
