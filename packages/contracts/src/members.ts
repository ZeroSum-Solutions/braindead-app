import { z } from "zod";
import { actionOutSchema, idCmdSchema, idSchema, instantSchema, listResponseSchema, obj } from "./primitives.js";
import { contactEmailInputSchema } from "./crm.js";

/** M2a auth model: roles and permissions per tenant. */
export const memberRoleSchema = z.enum(["owner", "staff"]);
export type MemberRole = z.infer<typeof memberRoleSchema>;
export const permissionSchema = z.enum([
  "calendar", "customers", "inbox.drafts", "members", "billing", "plan", "publish", "intake",
  "approve", "reports", "integrations", "agents", "business", "enrich", "outreach",
]);
export type Permission = z.infer<typeof permissionSchema>;
export const ROLE_PERMISSIONS: Readonly<Record<MemberRole, readonly Permission[]>> = Object.freeze({
  owner: Object.freeze([...permissionSchema.options]), staff: Object.freeze(["calendar", "customers", "inbox.drafts"] as const),
});
export const roleCan = (role: MemberRole, permission: Permission) => ROLE_PERMISSIONS[role].includes(permission);
export const memberEmailSchema = contactEmailInputSchema;

const memberCmd = <A extends string, P extends z.ZodObject<{ memberId: z.ZodType }>>(a: A, p: P) =>
  idCmdSchema(a, "member", p, "memberId");
export const inviteMemberInputSchema = obj({ memberId: idSchema, email: memberEmailSchema, role: memberRoleSchema });
export const inviteMemberCommandSchema = memberCmd("member.invite", inviteMemberInputSchema);
export const changeMemberRoleInputSchema = obj({ memberId: idSchema, role: memberRoleSchema });
export const changeMemberRoleCommandSchema = memberCmd("member.change-role", changeMemberRoleInputSchema);
export const removeMemberInputSchema = obj({ memberId: idSchema });
export const removeMemberCommandSchema = memberCmd("member.remove", removeMemberInputSchema);

export const memberRecordSchema = obj({
  id: idSchema, tenantId: idSchema, email: z.string(), userId: idSchema.nullable(),
  role: memberRoleSchema, status: z.enum(["invited", "active"]), createdAt: instantSchema, updatedAt: instantSchema,
});
export type MemberRecord = z.infer<typeof memberRecordSchema>;
export const memberOutputSchema = actionOutSchema(memberRecordSchema);
export const removeMemberOutputSchema = actionOutSchema(obj({ id: idSchema, removed: z.literal(true) }));
export const inviteMemberRequestSchema = obj({ email: memberEmailSchema, role: memberRoleSchema });
export const changeMemberRoleRequestSchema = obj({ role: memberRoleSchema });
export const memberListSchema = listResponseSchema(memberRecordSchema);

const meBaseShape = {
  tenantId: idSchema, userId: idSchema, memberId: idSchema, role: memberRoleSchema,
  businessName: z.string().optional(), email: z.string().optional(),
};
export const meResponseSchema = obj({ ...meBaseShape, permissions: z.array(permissionSchema) });
export type MeResponse = z.infer<typeof meResponseSchema>;
/** Non-strict rolling-deploy reader: drops unknown keys and accepts future permissions. */
export const meReadSchema = z.object({ ...meBaseShape, permissions: z.array(z.string()) });
