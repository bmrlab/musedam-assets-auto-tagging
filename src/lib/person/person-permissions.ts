import "server-only";

import { getAuthSession } from "@/app/(auth)/requestAuth";
import { getAccessPermissions } from "@/app/(tagging)/tagging/access/lib";
import { isAdminUserSlug } from "@/lib/admin";
import { idToSlug, slugToId } from "@/lib/slug";
import { fetchMuseDAMUser } from "@/musedam/user";
import prisma from "@/prisma/prisma";

export type PersonTypeVisibilityScope = "all" | "restricted";
export type PersonTypePrincipalType = "user" | "department" | "group";
export type PersonTypePermissionRole = "view" | "manage";

export type PersonTypePermissionInput = {
  principalType: PersonTypePrincipalType;
  principalSlug: string;
  role: PersonTypePermissionRole;
};

export type PersonTypePermissionRecord = {
  id: string;
  personTypeId: string;
  principalType: PersonTypePrincipalType;
  principalSlug: string;
  role: PersonTypePermissionRole;
};

export type PersonTypeAccessMap = {
  isAdmin: boolean;
  roleCode: "admin" | "content" | null;
  userSlug: string;
  departmentSlugs: string[];
  groupSlugs: string[];
  viewableTypeIds: string[];
  manageableTypeIds: string[];
  canViewType: (personTypeId: string | null | undefined) => boolean;
  canManageType: (personTypeId: string | null | undefined) => boolean;
  canViewAll: boolean;
  canManageAll: boolean;
};

export class PersonTypePermissionError extends Error {
  readonly code = "forbidden" as const;

  constructor(message = "You do not have permission to access this person group") {
    super(message);
    this.name = "PersonTypePermissionError";
  }
}

function normalizePrincipalSlugs(
  type: PersonTypePrincipalType,
  slugs: string[],
): Set<string> {
  const result = new Set<string>();
  const prefix = type === "user" ? "u/" : type === "department" ? "ud/" : "ug/";
  for (const raw of slugs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    result.add(trimmed);
    if (trimmed.startsWith(prefix)) {
      result.add(trimmed.slice(prefix.length));
    } else {
      result.add(`${prefix}${trimmed}`);
    }
  }
  return result;
}

export async function getPersonTypeAccessForUser({
  team,
  user,
}: {
  team: { id: number; slug: string };
  user: { id: number; slug: string; isAdmin?: boolean };
}): Promise<PersonTypeAccessMap> {
  let roleCode: "admin" | "content" | null = null;
  let departmentSlugs: string[] = [];
  let groupSlugs: string[] = [];
  let appAdmin = Boolean(user.isAdmin) || isAdminUserSlug(user.slug);

  try {
    const musedamUserId = slugToId("user", user.slug);
    const musedamUser = await fetchMuseDAMUser({ team, musedamUserId });
    roleCode = musedamUser.roleCode;
    departmentSlugs = (musedamUser.departmentIds ?? []).map((id) => idToSlug("department", id));
    groupSlugs = (musedamUser.groupIds ?? []).map((id) => idToSlug("group", id));
    if (roleCode === "admin") {
      appAdmin = true;
    }
  } catch {
    roleCode = null;
  }

  if (!appAdmin) {
    try {
      const accessPermissions = await getAccessPermissions(team.id);
      const userSet = normalizePrincipalSlugs("user", [user.slug]);
      const deptSet = normalizePrincipalSlugs("department", departmentSlugs);
      const groupSet = normalizePrincipalSlugs("group", groupSlugs);
      for (const perm of accessPermissions) {
        if (perm.role !== "admin") continue;
        if (userSet.has(perm.slug) || deptSet.has(perm.slug) || groupSet.has(perm.slug)) {
          appAdmin = true;
          break;
        }
      }
    } catch {
      appAdmin = Boolean(appAdmin);
    }
  }

  const personTypes = await prisma.assetPersonType.findMany({
    where: { teamId: team.id },
    include: { permissions: true },
    orderBy: [{ sort: "asc" }, { id: "asc" }],
  });

  if (appAdmin) {
    const allIds = personTypes.map((type) => type.id);
    return {
      isAdmin: true,
      roleCode: roleCode ?? "admin",
      userSlug: user.slug,
      departmentSlugs,
      groupSlugs,
      viewableTypeIds: allIds,
      manageableTypeIds: allIds,
      canViewType: () => true,
      canManageType: () => true,
      canViewAll: true,
      canManageAll: true,
    };
  }

  const userSlugs = normalizePrincipalSlugs("user", [user.slug]);
  const deptSlugs = normalizePrincipalSlugs("department", departmentSlugs);
  const grpSlugs = normalizePrincipalSlugs("group", groupSlugs);

  const viewableSet = new Set<string>();
  const manageableSet = new Set<string>();

  for (const type of personTypes) {
    if (type.visibilityScope !== "restricted") {
      viewableSet.add(type.id);
      manageableSet.add(type.id);
      continue;
    }

    for (const perm of type.permissions) {
      const matched =
        (perm.principalType === "user" && userSlugs.has(perm.principalSlug)) ||
        (perm.principalType === "department" && deptSlugs.has(perm.principalSlug)) ||
        (perm.principalType === "group" && grpSlugs.has(perm.principalSlug));

      if (!matched) continue;

      viewableSet.add(type.id);
      if (perm.role === "manage") {
        manageableSet.add(type.id);
      }
    }
  }

  const viewableTypeIds = personTypes.filter((t) => viewableSet.has(t.id)).map((t) => t.id);
  const manageableTypeIds = personTypes.filter((t) => manageableSet.has(t.id)).map((t) => t.id);

  return {
    isAdmin: false,
    roleCode,
    userSlug: user.slug,
    departmentSlugs,
    groupSlugs,
    viewableTypeIds,
    manageableTypeIds,
    canViewType: (personTypeId) => Boolean(personTypeId && viewableSet.has(personTypeId)),
    canManageType: (personTypeId) => Boolean(personTypeId && manageableSet.has(personTypeId)),
    canViewAll: viewableTypeIds.length === personTypes.length,
    canManageAll: manageableTypeIds.length === personTypes.length,
  };
}

export async function getPersonTypeAccessForCurrentUser(): Promise<PersonTypeAccessMap> {
  const session = await getAuthSession();
  if (!session?.user || !session.team) {
    throw new PersonTypePermissionError("Authentication required");
  }
  return getPersonTypeAccessForUser({
    team: session.team,
    user: session.user,
  });
}

export async function assertCanViewPersonType({
  team,
  user,
  personTypeId,
}: {
  team: { id: number; slug: string };
  user: { id: number; slug: string; isAdmin?: boolean };
  personTypeId: string | null | undefined;
}): Promise<PersonTypeAccessMap> {
  const access = await getPersonTypeAccessForUser({ team, user });
  if (!personTypeId) {
    if (!access.isAdmin) {
      throw new PersonTypePermissionError();
    }
    return access;
  }
  if (!access.canViewType(personTypeId)) {
    throw new PersonTypePermissionError();
  }
  return access;
}

export async function assertCanManagePersonType({
  team,
  user,
  personTypeId,
}: {
  team: { id: number; slug: string };
  user: { id: number; slug: string; isAdmin?: boolean };
  personTypeId: string | null | undefined;
}): Promise<PersonTypeAccessMap> {
  const access = await getPersonTypeAccessForUser({ team, user });
  if (!personTypeId) {
    if (!access.isAdmin) {
      throw new PersonTypePermissionError();
    }
    return access;
  }
  if (!access.canManageType(personTypeId)) {
    throw new PersonTypePermissionError();
  }
  return access;
}

export async function getPersonTypePermissions({
  teamId,
  personTypeId,
}: {
  teamId: number;
  personTypeId: string;
}): Promise<{
  visibilityScope: PersonTypeVisibilityScope;
  permissions: PersonTypePermissionRecord[];
}> {
  const personType = await prisma.assetPersonType.findFirst({
    where: { id: personTypeId, teamId },
    include: {
      permissions: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
    },
  });

  if (!personType) {
    throw new Error("Person group not found");
  }

  return {
    visibilityScope: personType.visibilityScope === "restricted" ? "restricted" : "all",
    permissions: personType.permissions.map((p) => ({
      id: p.id,
      personTypeId: p.personTypeId,
      principalType: (p.principalType === "department" || p.principalType === "group"
        ? p.principalType
        : "user") as PersonTypePrincipalType,
      principalSlug: p.principalSlug,
      role: (p.role === "view" ? "view" : "manage") as PersonTypePermissionRole,
    })),
  };
}

export async function savePersonTypePermissions({
  team,
  user,
  personTypeId,
  visibilityScope,
  permissions,
}: {
  team: { id: number; slug: string };
  user: { id: number; slug: string; isAdmin?: boolean };
  personTypeId: string;
  visibilityScope: PersonTypeVisibilityScope;
  permissions: PersonTypePermissionInput[];
}): Promise<{
  visibilityScope: PersonTypeVisibilityScope;
  permissions: PersonTypePermissionRecord[];
}> {
  const access = await getPersonTypeAccessForUser({ team, user });
  if (!access.isAdmin && !access.canManageType(personTypeId)) {
    throw new PersonTypePermissionError();
  }

  const personType = await prisma.assetPersonType.findFirst({
    where: { id: personTypeId, teamId: team.id },
    select: { id: true },
  });
  if (!personType) {
    throw new Error("Person group not found");
  }

  const deduped = new Map<string, PersonTypePermissionInput>();
  for (const item of permissions) {
    const slug = item.principalSlug.trim();
    if (!slug) continue;
    const principalType: PersonTypePrincipalType =
      item.principalType === "department" || item.principalType === "group"
        ? item.principalType
        : "user";
    const role: PersonTypePermissionRole = item.role === "view" ? "view" : "manage";
    const key = `${principalType}:${slug}`;
    const existing = deduped.get(key);
    if (!existing || role === "manage") {
      deduped.set(key, { principalType, principalSlug: slug, role });
    }
  }

  const normalizedPermissions = [...deduped.values()];

  const saved = await prisma.$transaction(async (tx) => {
    await tx.assetPersonType.update({
      where: { id: personTypeId },
      data: { visibilityScope },
    });

    await tx.assetPersonTypePermission.deleteMany({
      where: { personTypeId },
    });

    if (normalizedPermissions.length > 0) {
      await tx.assetPersonTypePermission.createMany({
        data: normalizedPermissions.map((item) => ({
          personTypeId,
          principalType: item.principalType,
          principalSlug: item.principalSlug,
          role: item.role,
        })),
      });
    }

    return tx.assetPersonTypePermission.findMany({
      where: { personTypeId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  });

  return {
    visibilityScope,
    permissions: saved.map((p) => ({
      id: p.id,
      personTypeId: p.personTypeId,
      principalType: (p.principalType === "department" || p.principalType === "group"
        ? p.principalType
        : "user") as PersonTypePrincipalType,
      principalSlug: p.principalSlug,
      role: (p.role === "view" ? "view" : "manage") as PersonTypePermissionRole,
    })),
  };
}
