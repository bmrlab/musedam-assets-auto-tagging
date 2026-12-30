"use client";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { dispatchMuseDAMClientAction } from "@/embed/message";
import { idToSlug } from "@/lib/slug";
import { MuseDAMID } from "@/musedam/types";
import { cn } from "@/lib/utils";
import { FolderTree, Loader2, Plus, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  fetchPersonFolderSubGalleryRulesAction,
  savePersonFolderSubGalleryRulesAction,
} from "./actions";
import type { PersonFolderSubGalleryRuleItem, PersonTypeItem } from "./types";

type TranslationFunction = (key: string, values?: Record<string, string | number>) => string;

type PersonSubGalleryRulesDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  personTypes: PersonTypeItem[];
};

export default function PersonSubGalleryRulesDialog({
  open,
  onOpenChange,
  personTypes,
}: PersonSubGalleryRulesDialogProps) {
  const t = useTranslations("Tagging.PersonLibrary") as TranslationFunction;

  const [rules, setRules] = useState<PersonFolderSubGalleryRuleItem[]>([]);
  const [canEdit, setCanEdit] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selectingFolders, setSelectingFolders] = useState(false);
  const [showManualForm, setShowManualForm] = useState(false);
  const [manualFolderName, setManualFolderName] = useState("");
  const [manualFolderId, setManualFolderId] = useState("");
  const [manualPathPrefix, setManualPathPrefix] = useState("");

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    void fetchPersonFolderSubGalleryRulesAction()
      .then((result) => {
        if (cancelled) return;
        if (!result.success) {
          toast.error(result.message);
          return;
        }
        setRules(result.data.rules);
        setCanEdit(result.data.canEdit);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open]);

  async function handleSelectFoldersFromHost() {
    setSelectingFolders(true);
    try {
      const initialSelectedFolders = rules
        .filter((rule) => rule.folderId && /^\d+$/.test(rule.folderId))
        .map((rule) => ({
          id: Number(rule.folderId),
          name: rule.folderName,
        }));

      const res = await dispatchMuseDAMClientAction("folder-selector-modal-open", {
        initialSelectedFolders,
        allMaterials: false,
      });

      if (!res || !Array.isArray(res.selectedFolders) || res.selectedFolders.length === 0) {
        return;
      }

      setRules((current) => {
        const next = [...current];
        for (const folder of res.selectedFolders) {
          const folderId = String(folder.id);
          const folderSlug = idToSlug("assetFolder", new MuseDAMID(folder.id));
          const exists = next.some(
            (rule) => rule.folderId === folderId || rule.folderSlug === folderSlug,
          );
          if (!exists) {
            next.push({
              id: crypto.randomUUID(),
              folderId,
              folderSlug,
              folderName: folder.name,
              personTypeIds: [],
              enabled: true,
            });
          }
        }
        return next;
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.includes("No parent window")) {
        setShowManualForm(true);
        toast.info(t("subGallery.standaloneFallbackHint"));
      } else {
        toast.error(t("subGallery.selectFoldersFailed"));
      }
    } finally {
      setSelectingFolders(false);
    }
  }

  function handleAddManualRule() {
    const folderName = manualFolderName.trim();
    const folderId = manualFolderId.trim();
    const folderPathPrefix = manualPathPrefix.trim();

    if (!folderName && !folderId && !folderPathPrefix) {
      toast.error(t("subGallery.manualFolderRequired"));
      return;
    }

    const normalizedFolderSlug =
      folderId && /^\d+$/.test(folderId)
        ? idToSlug("assetFolder", new MuseDAMID(Number(folderId)))
        : folderId.startsWith("f/")
          ? folderId
          : undefined;

    setRules((current) => [
      ...current,
      {
        id: crypto.randomUUID(),
        ...(folderId ? { folderId: folderId.replace(/^f\//, "") } : {}),
        ...(normalizedFolderSlug ? { folderSlug: normalizedFolderSlug } : {}),
        folderName: folderName || folderPathPrefix || folderId,
        ...(folderPathPrefix ? { folderPathPrefix } : {}),
        personTypeIds: [],
        enabled: true,
      },
    ]);

    setManualFolderName("");
    setManualFolderId("");
    setManualPathPrefix("");
  }

  function handleToggleRuleType(ruleId: string, personTypeId: string) {
    setRules((current) =>
      current.map((rule) => {
        if (rule.id !== ruleId) return rule;
        const exists = rule.personTypeIds.includes(personTypeId);
        return {
          ...rule,
          personTypeIds: exists
            ? rule.personTypeIds.filter((id) => id !== personTypeId)
            : [...rule.personTypeIds, personTypeId],
        };
      }),
    );
  }

  function handleToggleRuleEnabled(ruleId: string, enabled: boolean) {
    setRules((current) =>
      current.map((rule) => (rule.id === ruleId ? { ...rule, enabled } : rule)),
    );
  }

  function handleRemoveRule(ruleId: string) {
    setRules((current) => current.filter((rule) => rule.id !== ruleId));
  }

  async function handleSave() {
    setSaving(true);
    try {
      const result = await savePersonFolderSubGalleryRulesAction(rules);
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      setRules(result.data.rules);
      toast.success(t("subGallery.saved"));
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88vh] w-[760px] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-[16px] p-0">
        <DialogHeader className="border-b border-basic-3 px-5 py-4">
          <DialogTitle className="flex items-center gap-2 text-[16px] leading-6 font-semibold text-basic-9">
            <FolderTree className="size-4 text-primary-6" />
            {t("subGallery.title")}
          </DialogTitle>
          <DialogDescription className="text-[13px] leading-5 text-basic-5">
            {t("subGallery.description")}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          <div className="rounded-[8px] border border-primary-3 bg-primary-1/50 px-3.5 py-2.5 text-xs leading-5 text-basic-8">
            {t("subGallery.fallbackNotice")}
          </div>

          {canEdit ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={selectingFolders || loading}
                  onClick={() => void handleSelectFoldersFromHost()}
                  className="h-8 gap-1.5 rounded-[6px] px-3 text-xs"
                >
                  {selectingFolders ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <Plus className="size-3.5" />
                  )}
                  {t("subGallery.selectFolder")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setShowManualForm((current) => !current)}
                  className="h-8 rounded-[6px] px-3 text-xs"
                >
                  {t("subGallery.manualAddToggle")}
                </Button>
              </div>

              {showManualForm ? (
                <div className="grid grid-cols-1 gap-2 rounded-[8px] border border-basic-3 bg-basic-1 p-3 sm:grid-cols-[1fr_140px_1fr_auto]">
                  <Input
                    value={manualFolderName}
                    onChange={(event) => setManualFolderName(event.target.value)}
                    placeholder={t("subGallery.folderNamePlaceholder")}
                    className="h-8 bg-background text-xs"
                  />
                  <Input
                    value={manualFolderId}
                    onChange={(event) => setManualFolderId(event.target.value)}
                    placeholder={t("subGallery.folderIdPlaceholder")}
                    className="h-8 bg-background text-xs"
                  />
                  <Input
                    value={manualPathPrefix}
                    onChange={(event) => setManualPathPrefix(event.target.value)}
                    placeholder={t("subGallery.folderPathPlaceholder")}
                    className="h-8 bg-background text-xs"
                  />
                  <Button
                    type="button"
                    size="sm"
                    onClick={handleAddManualRule}
                    className="h-8 rounded-[6px] px-3 text-xs"
                  >
                    {t("subGallery.addRule")}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}

          {loading ? (
            <div className="flex items-center justify-center py-12 text-sm text-basic-5">
              <Loader2 className="mr-2 size-4 animate-spin" />
              {t("subGallery.loading")}
            </div>
          ) : rules.length === 0 ? (
            <div className="rounded-[8px] border border-dashed border-basic-4 px-4 py-10 text-center text-sm text-basic-5">
              {t("subGallery.empty")}
            </div>
          ) : (
            <div className="space-y-3">
              {rules.map((rule) => (
                <div
                  key={rule.id}
                  className={cn(
                    "space-y-3 rounded-[8px] border border-basic-3 bg-background p-4 transition-opacity",
                    !rule.enabled && "opacity-65",
                  )}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-basic-9">{rule.folderName}</span>
                        {rule.folderId ? (
                          <span className="rounded-[4px] border border-basic-3 bg-basic-1 px-1.5 py-0.5 font-mono text-[11px] text-basic-6">
                            ID: {rule.folderId}
                          </span>
                        ) : null}
                        {rule.folderPathPrefix ? (
                          <span className="rounded-[4px] border border-basic-3 bg-basic-1 px-1.5 py-0.5 font-mono text-[11px] text-basic-6">
                            {rule.folderPathPrefix}
                          </span>
                        ) : null}
                      </div>
                      <p className="text-xs text-basic-5">{t("subGallery.mappedGroupsLabel")}</p>
                    </div>

                    <div className="flex shrink-0 items-center gap-3">
                      <Switch
                        checked={rule.enabled}
                        disabled={!canEdit}
                        onCheckedChange={(checked) => handleToggleRuleEnabled(rule.id, checked)}
                        className="h-4 w-7 [&_[data-slot=switch-thumb]]:size-3 [&_[data-slot=switch-thumb]]:data-[state=checked]:translate-x-[calc(100%+2px)] [&_[data-slot=switch-thumb]]:data-[state=unchecked]:translate-x-[2px]"
                      />
                      {canEdit ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          onClick={() => handleRemoveRule(rule.id)}
                          className="size-8 text-basic-5 hover:text-danger-6"
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {personTypes.map((type) => {
                      const checked = rule.personTypeIds.includes(type.id);
                      return (
                        <label
                          key={type.id}
                          className={cn(
                            "inline-flex cursor-pointer items-center gap-1.5 rounded-[6px] border px-2.5 py-1 text-xs transition-colors",
                            checked
                              ? "border-primary-5 bg-primary-1 text-primary-6"
                              : "border-basic-3 bg-basic-1/60 text-basic-7 hover:border-basic-4",
                            !canEdit && "cursor-default",
                          )}
                        >
                          <Checkbox
                            checked={checked}
                            disabled={!canEdit}
                            onCheckedChange={() => handleToggleRuleType(rule.id, type.id)}
                            className="size-3.5"
                          />
                          <span>{type.name}</span>
                        </label>
                      );
                    })}
                  </div>

                  {rule.personTypeIds.length === 0 ? (
                    <p className="text-xs text-amber-600 dark:text-amber-400">
                      {t("subGallery.noGroupSelectedHint")}
                    </p>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>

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
          {canEdit ? (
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
