import { z } from "zod";
import {
  actionOutSchema, idCmdSchema, idSchema, intRange, listResponseSchema,
  obj, posInt, postgresText, storedInstantSchema, supportedInstantSchema,
} from "./primitives.js";

/** F-1..F-8: fact provenance and freshness. */
export const sourceSubjectTypeSchema = z.enum([
  "contact", "deal", "booking", "booking_resource", "intake_item", "media_asset", "catalog_item", "knowledge_entry",
]);
export type SourceSubjectType = z.infer<typeof sourceSubjectTypeSchema>;
export const sourceSubjectSchema = obj({ type: sourceSubjectTypeSchema, id: idSchema });
export const sourceNameSchema = z.string().regex(/^[a-z][a-z0-9_.-]{0,62}$/, "Not a source name");
export const SOURCE_MAX_FRESH_MINUTES = 525_600;
export const observeSourceInputSchema = obj({
  sourceRecordId: idSchema, subject: sourceSubjectSchema, source: sourceNameSchema,
  sourceRef: postgresText(1, 500).optional(), observedAt: supportedInstantSchema.optional(),
  freshForMinutes: intRange(1, SOURCE_MAX_FRESH_MINUTES).optional(),
});
export const observeSourceCommandSchema = idCmdSchema("source.observe", "source_record", observeSourceInputSchema, "sourceRecordId");
export const sourceRecordSchema = obj({
  id: idSchema, tenantId: idSchema, subject: sourceSubjectSchema, source: z.string(),
  sourceRef: z.string().nullable(), observedAt: storedInstantSchema, freshUntil: storedInstantSchema.nullable(),
  fresh: z.boolean(), revision: posInt, recordedBy: idSchema, recordedAt: storedInstantSchema, updatedAt: storedInstantSchema,
});
export type SourceRecord = z.infer<typeof sourceRecordSchema>;
export const observeSourceOutputSchema = actionOutSchema(obj({ record: sourceRecordSchema, applied: z.boolean() }));
export const observeSourceRequestSchema = observeSourceInputSchema.omit({ sourceRecordId: true });
export const listSourcesQuerySchema = obj({ subjectType: sourceSubjectTypeSchema, subjectId: idSchema });
export const sourceListSchema = listResponseSchema(sourceRecordSchema);
export type SourceList = z.infer<typeof sourceListSchema>; export type SourceSubject = z.infer<typeof sourceSubjectSchema>;
