"use client";

import { DepartmentIcon, TeamIcon } from "@/components/ui";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { dispatchMuseDAMClientAction } from "@/embed/message";
import { idToSlug } from "@/lib/slug";
import { cn } from "@/lib/utils";
import { Globe, Loader2, Lock, Plus, ShieldCheck, Trash2, User } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { fetchPersonTypePermissionsAction, savePersonTypePermissionsAction } from "./actions";
import type {
  PersonTypeItem,
  PersonTypePermissionItem,
  PersonTypePermissionRole,
  PersonTypePrincipalType,
  PersonTypeVisibilityScope,
} from "./types";

type TranslationFunction = (key: string, values?: Record<string, string | number>) => string;

type PersonTypePermissionsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  personTypes: PersonTypeItem[];
  initialTypeId?: string | null;
  isAdmin: boolean;
  onUpdated: (
    typeId: string,
    visibilityScope: PersonTypeVisibilityScope,
    permissionCount: number,
  ) => void;
};

function normalizeManualSlug(type: PersonTypePrincipalType, rawValue: string) {
  const trimmed = rawValue.trim();
  if (!trimmed) return "";
  const prefix = type === "user" ? "u/" : type === "department" ? "ud/" : "ug/";
  return trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
}

function stripSlugPrefix(slug: string) {
  const slashIndex = slug.indexOf("/");
  return slashIndex >= 0 ? slug.slice(slashIndex + 1) : slug;
}

export default function PersonTypePermissionsDialog({
  open,
  onOpenChange,
  personTypes,
  initialTypeId,
  isAdmin,
  onUpdated,
}: PersonTypePermissionsDialogProps) {
  const t = useTranslations("Tagging.PersonLibrary") as TranslationFunction;

  const manageableTypes = useMemo(
    () => (isAdmin ? personTypes : personTypes.filter((type) => type.canManage)),
    [isAdmin, personTypes],
  );

  const [selectedTypeId, setSelectedTypeId] = useState<string | null>(null);
  const [visibilityScope, setVisibilityScope] = useState<PersonTypeVisibilityScope>("all");
  const [permissions, setPermissions] = useState<PersonTypePermissionItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selectingMembers, setSelectingMembers] = useState(false);
  const [showManualForm, setShowManualForm] = useState(false);
  const [manualType, setManualType] = useState<PersonTypePrincipalType>("user");
  const [manualSlug, setManualSlug] = useState("");
  const [manualRole, setManualRole] = useState<PersonTypePermissionRole>("manage");

  useEffect(() => {
    if (!open) return;
    const preferred =
      initialTypeId && manageableTypes.some((item) => item.id === initialTypeId)
        ? initialTypeId
        : (manageableTypes[0]?.id ?? null);
    setSelectedTypeId(preferred);
    setShowManualForm(false);
  }, [open, initialTypeId, manageableTypes]);

  useEffect(() => {
    if (!open || !selectedTypeId) return;
    let cancelled = false;
    setLoading(true);
    void fetchPersonTypePermissionsAction(selectedTypeId)
      .then((result) => {
        if (cancelled) return;
        if (!result.success) {
          toast.error(result.message);
          return;
        }
        setVisibilityScope(result.data.visibilityScope);
        setPermissions(result.data.permissions);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, selectedTypeId]);

  const selectedType = useMemo(
    () => manageableTypes.find((type) => type.id === selectedTypeId) ?? null,
    [manageableTypes, selectedTypeId],
  );

  async function handleSelectMembersFromHost() {
    setSelectingMembers(true);
    try {
      const selectedItems = {
        members: permissions
          .filter((item) => item.principalType === "user")
          .map((item) => ({
            id: stripSlugPrefix(item.principalSlug),
            name: item.principalName || item.principalSlug,
          })),
        departments: permissions
          .filter((item) => item.principalType === "department")
          .map((item) => ({
            id: stripSlugPrefix(item.principalSlug),
            name: item.principalName || item.principalSlug,
          })),
        groups: permissions
          .filter((item) => item.principalType === "group")
          .map((item) => ({
            id: stripSlugPrefix(item.principalSlug),
            name: item.principalName || item.principalSlug,
          })),
      };

      const res = await dispatchMuseDAMClientAction("member-selector-modal-open", {
        canSelectMe: true,
        title: selectedType
          ? t("permissions.selectorTitle", { group: selectedType.name })
          : t("permissions.title"),
        selectedItems,
      });

      if (!res) {
        return;
      }

      const existingRoleMap = new Map(
        permissions.map((item) => [`${item.principalType}:${item.principalSlug}`, item.role]),
      );

      const nextList: PersonTypePermissionItem[] = [];

      for (const member of res.members ?? []) {
        const slug = idToSlug("user", member.id);
        nextList.push({
          principalType: "user",
          principalSlug: slug,
          principalName: member.name,
          avatarUrl: member.avatarUrl,
          role: existingRoleMap.get(`user:${slug}`) ?? "manage",
        });
      }

      for (const dept of res.departments ?? []) {
        const slug = idToSlug("department", dept.id);
        nextList.push({
          principalType: "department",
          principalSlug: slug,
          principalName: dept.name,
          role: existingRoleMap.get(`department:${slug}`) ?? "manage",
        });
      }

      for (const group of res.groups ?? []) {
        const slug = idToSlug("group", group.id);
        nextList.push({
          principalType: "group",
          principalSlug: slug,
          principalName: group.name,
          role: existingRoleMap.get(`group:${slug}`) ?? "manage",
        });
      }

      setPermissions(nextList);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.includes("No parent window")) {
        setShowManualForm(true);
        toast.info(t("permissions.standaloneFallbackHint"));
      } else {
        toast.error(t("permissions.selectMembersFailed"));
      }
    } finally {
      setSelectingMembers(false);
    }
  }

  function handleAddManualPrincipal() {
    const normalizedSlug = normalizeManualSlug(manualType, manualSlug);
    if (!normalizedSlug) {
      toast.error(t("permissions.manualSlugRequired"));
      return;
    }

    setPermissions((current) => {
      const key = `${manualType}:${normalizedSlug}`;
      const exists = current.some((item) => `${item.principalType}:${item.principalSlug}` === key);
      if (exists) {
        return current.map((item) =>
          `${item.principalType}:${item.principalSlug}` === key
            ? { ...item, role: manualRole }
            : item,
        );
      }
      return [
        ...current,
        {
          principalType: manualType,
          principalSlug: normalizedSlug,
          principalName: normalizedSlug,
          role: manualRole,
        },
      ];
    });
    setManualSlug("");
  }

  function handleChangeRole(
    principalType: PersonTypePrincipalType,
    principalSlug: string,
    role: PersonTypePermissionRole,
  ) {
    setPermissions((current) =>
      current.map((item) =>
        item.principalType === principalType && item.principalSlug === principalSlug
          ? { ...item, role }
          : item,
      ),
    );
  }

  function handleRemovePrincipal(principalType: PersonTypePrincipalType, principalSlug: string) {
    setPermissions((current) =>
      current.filter(
        (item) => !(item.principalType === principalType && item.principalSlug === principalSlug),
      ),
    );
  }

  async function handleSave() {
    if (!selectedTypeId) return;
    setSaving(true);
    try {
      const result = await savePersonTypePermissionsAction({
        personTypeId: selectedTypeId,
        visibilityScope,
        permissions:
          visibilityScope === "all"
            ? []
            : permissions.map((item) => ({
                principalType: item.principalType,
                principalSlug: item.principalSlug,
                role: item.role,
              })),
      });

      if (!result.success) {
        toast.error(result.message);
        return;
      }

      onUpdated(
        result.data.personTypeId,
        result.data.visibilityScope,
        result.data.permissionCount,
      );
      toast.success(t("permissions.saved"));
    } finally {
      setSaving(false);
    }
  }

  function renderPrincipalAvatar(item: PersonTypePermissionItem) {
    if (item.principalType === "user" && item.avatarUrl) {
      return (
        <img
          src={item.avatarUrl}
          alt={item.principalName || item.principalSlug}
          referrerPolicy="no-referrer"
          className="size-8 shrink-0 rounded-full border border-basic-3 object-cover"
        />
      );
    }

    return (
      <span
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-medium text-white",
          item.principalType === "group" ? "bg-primary-6" : "bg-[#94A3B8]",
        )}
      >
        {item.principalType === "department" ? (
          <DepartmentIcon className="size-3.5" />
        ) : item.principalType === "group" ? (
          <TeamIcon className="size-3.5" />
        ) : (
          <User className="size-3.5" />
        )}
      </span>
    );
  }

  function getPrincipalTypeLabel(type: PersonTypePrincipalType) {
    switch (type) {
      case "department":
        return t("permissions.principalDepartment");
      case "group":
        return t("permissions.principalGroup");
      default:
        return t("permissions.principalUser");
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88vh] w-[780px] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-[16px] p-0">
        <DialogHeader className="border-b border-basic-3 px-5 py-4">
          <DialogTitle className="flex items-center gap-2 text-[16px] leading-6 font-semibold text-basic-9">
            <ShieldCheck className="size-4 text-primary-6" />
            {t("permissions.title")}
          </DialogTitle>
          <DialogDescription className="text-[13px] leading-5 text-basic-5">
            {t("permissions.description")}
          </DialogDescription>
        </DialogHeader>

        {manageableTypes.length === 0 ? (
          <div className="px-5 py-12 text-center text-sm text-basic-5">
            {t("permissions.noManageableGroups")}
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-cols-[220px_1fr]">
            <div className="border-b border-basic-3 bg-basic-1/50 p-3 md:overflow-y-auto md:border-r md:border-b-0">
              <div className="mb-2 px-2 text-xs font-medium text-basic-5">
                {t("permissions.groupListLabel")}
              </div>
              <div className="flex flex-row gap-1 overflow-x-auto md:flex-col">
                {manageableTypes.map((type) => {
                  const isActive = type.id === selectedTypeId;
                  const isRestricted = type.visibilityScope === "restricted";
                  return (
                    <button
                      key={type.id}
                      type="button"
                      onClick={() => setSelectedTypeId(type.id)}
                      className={cn(
                        "flex shrink-0 items-center justify-between gap-2 rounded-[6px] px-2.5 py-2 text-left text-[13px] transition-colors",
                        isActive
                          ? "bg-primary-1 font-medium text-primary-6"
                          : "text-basic-8 hover:bg-basic-2/60",
                      )}
                    >
                      <span className="truncate">{type.name}</span>
                      {isRestricted ? (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-[4px] border border-primary-3 bg-background px-1.5 py-0.5 text-[11px] font-normal text-primary-6">
                          <Lock className="size-2.5" />
                          {type.permissionCount}
                        </span>
                      ) : (
                        <Globe className="size-3.5 shrink-0 text-basic-5" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex min-h-0 flex-col overflow-y-auto p-5">
              {loading ? (
                <div className="flex flex-1 items-center justify-center py-12 text-sm text-basic-5">
                  <Loader2 className="mr-2 size-4 animate-spin" />
                  {t("permissions.loading")}
                </div>
              ) : selectedType ? (
                <div className="space-y-5">
                  <div>
                    <div className="text-sm font-medium text-basic-9">
                      {t("permissions.scopeLabel", { group: selectedType.name })}
                    </div>
                    <RadioGroup
                      value={visibilityScope}
                      onValueChange={(value) =>
                        setVisibilityScope(value as PersonTypeVisibilityScope)
                      }
                      className="mt-3 space-y-2.5"
                    >
                      <label
                        htmlFor="person-type-scope-all"
                        className={cn(
                          "flex cursor-pointer items-start gap-3 rounded-[8px] border p-3 transition-colors",
                          visibilityScope === "all"
                            ? "border-primary-5 bg-primary-1/40"
                            : "border-basic-3 hover:border-basic-4",
                        )}
                      >
                        <RadioGroupItem
                          value="all"
                          id="person-type-scope-all"
                          className="mt-0.5"
                        />
                        <div className="space-y-0.5">
                          <div className="text-sm font-medium text-basic-8">
                            {t("permissions.scopeAll")}
                          </div>
                          <p className="text-xs text-basic-5">{t("permissions.scopeAllDesc")}</p>
                        </div>
                      </label>

                      <label
                        htmlFor="person-type-scope-restricted"
                        className={cn(
                          "flex cursor-pointer items-start gap-3 rounded-[8px] border p-3 transition-colors",
                          visibilityScope === "restricted"
                            ? "border-primary-5 bg-primary-1/40"
                            : "border-basic-3 hover:border-basic-4",
                        )}
                      >
                        <RadioGroupItem
                          value="restricted"
                          id="person-type-scope-restricted"
                          className="mt-0.5"
                        />
                        <div className="space-y-0.5">
                          <div className="text-sm font-medium text-basic-8">
                            {t("permissions.scopeRestricted")}
                          </div>
                          <p className="text-xs text-basic-5">
                            {t("permissions.scopeRestrictedDesc")}
                          </p>
                        </div>
                      </label>
                    </RadioGroup>
                  </div>

                  {visibilityScope === "restricted" ? (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Label className="text-sm font-medium text-basic-8">
                          {t("permissions.assignedMembersLabel", { count: permissions.length })}
                        </Label>
                        <div className="flex items-center gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => setShowManualForm((current) => !current)}
                            className="h-8 rounded-[6px] px-2.5 text-xs"
                          >
                            {t("permissions.manualAddToggle")}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            disabled={selectingMembers}
                            onClick={() => void handleSelectMembersFromHost()}
                            className="h-8 gap-1 rounded-[6px] px-3 text-xs"
                          >
                            {selectingMembers ? (
                              <Loader2 className="size-3.5 animate-spin" />
                            ) : (
                              <Plus className="size-3.5" />
                            )}
                            {t("permissions.selectMembers")}
                          </Button>
                        </div>
                      </div>

                      {showManualForm ? (
                        <div className="flex flex-wrap items-center gap-2 rounded-[8px] border border-basic-3 bg-basic-1 p-3">
                          <Select
                            value={manualType}
                            onValueChange={(value) =>
                              setManualType(value as PersonTypePrincipalType)
                            }
                          >
                            <SelectTrigger size="sm" className="h-8 w-[120px] bg-background">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="user">
                                {t("permissions.principalUser")}
                              </SelectItem>
                              <SelectItem value="department">
                                {t("permissions.principalDepartment")}
                              </SelectItem>
                              <SelectItem value="group">
                                {t("permissions.principalGroup")}
                              </SelectItem>
                            </SelectContent>
                          </Select>

                          <Input
                            value={manualSlug}
                            onChange={(event) => setManualSlug(event.target.value)}
                            placeholder={t("permissions.manualSlugPlaceholder")}
                            className="h-8 min-w-[140px] flex-1 bg-background text-xs"
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                event.preventDefault();
                                handleAddManualPrincipal();
                              }
                            }}
                          />

                          <Select
                            value={manualRole}
                            onValueChange={(value) =>
                              setManualRole(value as PersonTypePermissionRole)
                            }
                          >
                            <SelectTrigger size="sm" className="h-8 w-[110px] bg-background">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="manage">{t("permissions.roleManage")}</SelectItem>
                              <SelectItem value="view">{t("permissions.roleView")}</SelectItem>
                            </SelectContent>
                          </Select>

                          <Button
                            type="button"
                            size="sm"
                            onClick={handleAddManualPrincipal}
                            className="h-8 rounded-[6px] px-3 text-xs"
                          >
                            {t("permissions.addPrincipal")}
                          </Button>
                        </div>
                      ) : null}

                      <div className="rounded-[8px] border border-basic-3">
                        {permissions.length === 0 ? (
                          <div className="px-4 py-6 text-center text-xs text-basic-5">
                            {t("permissions.emptyRestrictedHint")}
                          </div>
                        ) : (
                          <div className="divide-y divide-basic-3">
                            {permissions.map((item) => (
                              <div
                                key={`${item.principalType}:${item.principalSlug}`}
                                className="flex items-center justify-between gap-3 px-3 py-2.5"
                              >
                                <div className="flex min-w-0 items-center gap-2.5">
                                  {renderPrincipalAvatar(item)}
                                  <div className="min-w-0">
                                    <div className="truncate text-sm font-medium text-basic-8">
                                      {item.principalName || item.principalSlug}
                                    </div>
                                    <div className="truncate text-xs text-basic-5">
                                      {getPrincipalTypeLabel(item.principalType)} ·{" "}
                                      <span className="font-mono">{item.principalSlug}</span>
                                    </div>
                                  </div>
                                </div>
                                <div className="flex shrink-0 items-center gap-2">
                                  <Select
                                    value={item.role}
                                    onValueChange={(value) =>
                                      handleChangeRole(
                                        item.principalType,
                                        item.principalSlug,
                                        value as PersonTypePermissionRole,
                                      )
                                    }
                                  >
                                    <SelectTrigger size="sm" className="h-8 w-[112px] text-xs">
                                      <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                      <SelectItem value="manage">
                                        {t("permissions.roleManage")}
                                      </SelectItem>
                                      <SelectItem value="view">
                                        {t("permissions.roleView")}
                                      </SelectItem>
                                    </SelectContent>
                                  </Select>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    onClick={() =>
                                      handleRemovePrincipal(
                                        item.principalType,
                                        item.principalSlug,
                                      )
                                    }
                                    className="size-8 text-basic-5 hover:text-danger-6"
                                  >
                                    <Trash2 className="size-4" />
                                  </Button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        )}

        <DialogFooter className="border-t border-basic-3 px-5 py-3">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={saving}
            className="h-8 rounded-[6px] px-3"
          >
            {t("dialog.cancel")}
          </Button>
          {selectedType ? (
            <Button
              type="button"
              onClick={() => void handleSave()}
              disabled={saving || loading}
              className="h-8 rounded-[6px] px-4"
            >
              {saving ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : null}
              {t("dialog.save")}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
