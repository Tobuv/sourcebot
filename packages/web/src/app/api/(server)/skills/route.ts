import { loadAgentContext } from "@/features/deepSearch/guidance/context.server";
import { BUILTIN_SKILLS } from "@/features/deepSearch/skills/builtin";
import type { CatalogSkill } from "@/features/deepSearch/skills/catalog";
import { getVisibleSkills, toSkillInfo } from "@/features/skills/skills.server";
import { SkillInfo } from "@/features/skills/skillUtils";
import { apiHandler } from "@/lib/apiHandler";
import { serviceErrorResponse } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import { sew } from "@/middleware/sew";
import { withOptionalAuth } from "@/middleware/withAuth";

export type ListSkillsResponse = SkillInfo[];

/** A built-in or repository skill, which cannot be edited. */
const toCatalogSkillInfo = (skill: CatalogSkill, isShadowed: boolean): SkillInfo => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    instructions: skill.instructions,
    scope: skill.level === 'user' ? 'PERSONAL' : 'WORKSPACE',
    autoInvoke: skill.autoInvoke,
    canEdit: false,
    updatedAt: '',
    isShadowed,
    origin: skill.origin,
    ...(skill.level ? { level: skill.level } : {}),
    ...(skill.source ? { source: skill.source } : {}),
});

/**
 * Lists the skills visible to the current user: their personal skills, the
 * org's workspace skills, the skills of the guidance repositories they can
 * see and the built-in skills. Internal API, not part of the public API.
 */
export const GET = apiHandler(async () => {
    const result = await sew(() =>
        withOptionalAuth(async ({ org, user, role, prisma }) => {
            const stored = await getVisibleSkills({ prisma, orgId: org.id, userId: user?.id, includeShadowed: true });
            if (!user) {
                return [
                    ...stored.map((skill) => toSkillInfo(skill, undefined, role, skill.isShadowed)),
                    ...BUILTIN_SKILLS.map((skill) => toCatalogSkillInfo(skill, stored.some((other) => other.name === skill.name))),
                ] satisfies ListSkillsResponse;
            }

            const context = await loadAgentContext({ prisma, orgId: org.id, userId: user.id });
            const shadowedIds = new Set(context.shadowed.map((skill) => skill.id));
            return [
                ...stored.map((skill) => toSkillInfo(skill, user.id, role, shadowedIds.has(skill.id))),
                ...[...context.skills, ...context.shadowed]
                    .filter((skill) => skill.origin !== 'stored')
                    .map((skill) => toCatalogSkillInfo(skill, shadowedIds.has(skill.id))),
            ] satisfies ListSkillsResponse;
        })
    );

    if (isServiceError(result)) {
        return serviceErrorResponse(result);
    }

    return Response.json(result);
});
