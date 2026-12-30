"use client";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TagsIcon } from "@/components/ui/icons";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { dispatchMuseDAMClientAction } from "@/embed/message";
import {
  CLIENT_IMAGE_PREPARATION_ERROR_CODES,
  getClientImagePreparationErrorCode,
  prepareClientImageUpload,
} from "@/lib/brand/browser-image";
import { MAX_TOTAL_NEW_REFERENCE_UPLOAD_BYTES } from "@/lib/brand/upload-constants";
import { uploadS3ObjectFromBrowser } from "@/lib/s3-browser-upload";
import { Loader2, Plus, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import DialogTagSelector from "../components/DialogTagSelector";
import {
  createAssetPersonAction,
  prepareAssetLibraryPersonImagesAction,
  preparePersonImageUploadAction,
  updateAssetPersonAction,
} from "./actions";
import PersonTypeSelect from "./PersonTypeSelect";
import SignedPersonImage from "./SignedPersonImage";
import { PersonItem, PersonTagTreeNode, PersonTypeItem } from "./types";

type DraftImage = {
  id: string;
  existingImageId?: string;
  assetLibraryUploadedImage?: {
    objectKey: string;
    mimeType: string;
    size: number;
    name: string;
  };
  previewUrl: string;
  signedUrl?: string;
  signedUrlExpiresAt?: number;
  name: string;
  file?: File;
  shouldRevokePreviewUrl?: boolean;
};

type TranslationFunction = (key: string, values?: Record<string, string | number>) => string;

type PersonDialogProps = {
  open: boolean;
  mode: "create" | "edit";
  person: PersonItem | null;
  personTypes: PersonTypeItem[];
  usedPersonTypeIds: string[];
  tags: PersonTagTreeNode[];
  isAdmin: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (person: PersonItem) => void;
  onPersonTypesChange: (types: PersonTypeItem[]) => void;
  onPersonTypeRenamed: (typeId: string, name: string) => void;
  onPersonTypeDeleted: (typeId: string) => void;
};

function revokeDraftImageUrls(images: DraftImage[]) {
  for (const image of images) {
    if (image.shouldRevokePreviewUrl) {
      URL.revokeObjectURL(image.previewUrl);
    }
  }
}

function buildDraftImages(person: PersonItem | null, t: TranslationFunction) {
  if (!person) {
    return [];
  }

  return person.images.map((image, index) => ({
    id: `existing-${image.id}`,
    existingImageId: image.id,
    previewUrl: image.signedUrl,
    signedUrl: image.signedUrl,
    signedUrlExpiresAt: image.signedUrlExpiresAt,
    name: t("imageAltIndex", { name: person.name, index: index + 1 }),
    shouldRevokePreviewUrl: false,
  }));
}

export default function PersonDialog({
  open,
  mode,
  person,
  personTypes,
  usedPersonTypeIds,
  tags,
  isAdmin,
  onOpenChange,
  onSaved,
  onPersonTypesChange,
  onPersonTypeRenamed,
  onPersonTypeDeleted,
}: PersonDialogProps) {
  const t = useTranslations("Tagging.PersonLibrary") as TranslationFunction;
  const tBrand = useTranslations("Tagging.BrandLibrary") as TranslationFunction;
  const [name, setName] = useState("");
  const [externalId, setExternalId] = useState("");
  const [personTypeId, setPersonTypeId] = useState<string | null>(null);
  const [selectedTagIds, setSelectedTagIds] = useState<number[]>([]);
  const [notes, setNotes] = useState("");
  const [images, setImages] = useState<DraftImage[]>([]);
  const [previewImage, setPreviewImage] = useState<DraftImage | null>(null);
  const [isSelectingAssets, setIsSelectingAssets] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imagesRef = useRef<DraftImage[]>([]);

  const selectablePersonTypes = useMemo(
    () =>
      personTypes.filter(
        (type) => type.canManage || (mode === "edit" && type.id === person?.personTypeId),
      ),
    [mode, person?.personTypeId, personTypes],
  );

  useEffect(() => {
    if (!open) {
      return;
    }

    setName(person?.name ?? "");
    setExternalId(person?.externalId ?? "");
    setPersonTypeId(person?.personTypeId ?? null);
    setSelectedTagIds(
      person?.tags.map((tag) => tag.assetTagId).filter((id): id is number => Boolean(id)) ?? [],
    );
    setNotes(person?.notes ?? "");
    setImages((current) => {
      revokeDraftImageUrls(current);
      return buildDraftImages(person, t);
    });
  }, [open, person, t]);

  useEffect(() => {
    imagesRef.current = images;
  }, [images]);

  useEffect(() => {
    return () => {
      revokeDraftImageUrls(imagesRef.current);
    };
  }, []);

  const fallbackType =
    person?.personTypeId && !selectablePersonTypes.some((type) => type.id === person.personTypeId)
      ? {
          id: person.personTypeId,
          name: person.personTypeName,
        }
      : null;
  const trimmedName = name.trim();
  const hasValidPersonType =
    Boolean(personTypeId) && selectablePersonTypes.some((type) => type.id === personTypeId);
  const hasImages = images.length > 0;
  const hasSelectedTags = selectedTagIds.length > 0;
  const isSubmitDisabled =
    isSaving || !trimmedName || !hasValidPersonType || !hasImages || !hasSelectedTags;

  function getUploadErrorMessage(error: unknown) {
    switch (getClientImagePreparationErrorCode(error)) {
      case CLIENT_IMAGE_PREPARATION_ERROR_CODES.fileTooLarge:
        return tBrand("uploadErrors.fileTooLarge");
      case CLIENT_IMAGE_PREPARATION_ERROR_CODES.imageLoadFailed:
        return tBrand("uploadErrors.imageLoadFailed");
      case CLIENT_IMAGE_PREPARATION_ERROR_CODES.compressionTargetUnreachable:
        return tBrand("uploadErrors.compressionTargetUnreachable");
      case CLIENT_IMAGE_PREPARATION_ERROR_CODES.compressionFailed:
        return tBrand("uploadErrors.compressionFailed");
      default:
        return error instanceof Error ? error.message : tBrand("uploadErrors.compressionFailed");
    }
  }

  async function handleSelectImages(event: React.ChangeEvent<HTMLInputElement>) {
    const fileList = Array.from(event.target.files ?? []);
    event.target.value = "";

    if (fileList.length === 0) {
      return;
    }

    const nextImages: DraftImage[] = [];

    for (const file of fileList) {
      try {
        const preparedFile = await prepareClientImageUpload(file, { preserveOriginal: true });
        nextImages.push({
          id: `new-${crypto.randomUUID()}`,
          previewUrl: URL.createObjectURL(preparedFile),
          name: preparedFile.name,
          file: preparedFile,
          shouldRevokePreviewUrl: true,
        });
      } catch (error) {
        toast.error(getUploadErrorMessage(error));
      }
    }

    if (nextImages.length > 0) {
      setImages((current) => [...current, ...nextImages]);
    }
  }

  async function handleSelectImagesFromAssetLibrary() {
    try {
      setIsSelectingAssets(true);
      const res = await dispatchMuseDAMClientAction("assets-selector-modal-open", {});

      if (!res) {
        return;
      }

      const assets = res.selectedAssets;
      if (!Array.isArray(assets) || assets.length === 0) {
        toast.info(tBrand("uploadErrors.noAssetsSelected"));
        return;
      }

      const validAssets = assets
        .map((asset) => ({
          name: asset.name,
          downloadUrl: asset.downloadUrl ?? asset.url,
        }))
        .filter((asset) => Boolean(asset.downloadUrl));

      if (validAssets.length === 0) {
        toast.error(tBrand("uploadErrors.invalidAssets"));
        return;
      }

      const result = await prepareAssetLibraryPersonImagesAction(
        validAssets as Array<{ name: string; downloadUrl: string }>,
      );

      if (!result.success) {
        toast.error(result.message);
        return;
      }

      const nextImages: DraftImage[] = result.data.images.map((image) => ({
        id: `asset-library-${crypto.randomUUID()}`,
        assetLibraryUploadedImage: {
          objectKey: image.objectKey,
          mimeType: image.mimeType,
          size: image.size,
          name: image.name,
        },
        previewUrl: image.signedUrl,
        signedUrl: image.signedUrl,
        signedUrlExpiresAt: image.signedUrlExpiresAt,
        name: image.name,
        shouldRevokePreviewUrl: false,
      }));

      setImages((current) => [...current, ...nextImages]);
    } catch (error) {
      console.error("Select assets from library failed", error);
      toast.error(t("uploadErrors.selectFromLibraryFailed"));
    } finally {
      setIsSelectingAssets(false);
    }
  }

  function removeImage(imageId: string) {
    setImages((current) => {
      const target = current.find((image) => image.id === imageId);
      if (target?.shouldRevokePreviewUrl) {
        URL.revokeObjectURL(target.previewUrl);
      }

      return current.filter((image) => image.id !== imageId);
    });
  }

  async function uploadLocalDraftImage(image: DraftImage): Promise<DraftImage> {
    if (!image.file) {
      return image;
    }

    const contentType = image.file.type || "application/octet-stream";
    const result = await preparePersonImageUploadAction({
      name: image.file.name,
      mimeType: contentType,
      size: image.file.size,
    });

    if (!result.success) {
      throw new Error(result.message);
    }

    const uploadResponse = await uploadS3ObjectFromBrowser({
      uploadUrl: result.data.image.uploadUrl,
      file: image.file,
      contentType: result.data.image.mimeType,
    });

    if (!uploadResponse.ok) {
      throw new Error(t("uploadErrors.imageLoadFailed"));
    }

    return {
      ...image,
      file: undefined,
      assetLibraryUploadedImage: {
        objectKey: result.data.image.objectKey,
        mimeType: result.data.image.mimeType,
        size: result.data.image.size,
        name: result.data.image.name,
      },
      signedUrl: result.data.image.signedUrl,
      signedUrlExpiresAt: result.data.image.signedUrlExpiresAt,
    };
  }

  async function uploadLocalDraftImages(draftImages: DraftImage[]) {
    const nextImages = await Promise.all(draftImages.map((image) => uploadLocalDraftImage(image)));
    setImages(nextImages);
    return nextImages;
  }

  async function handleSubmit() {
    if (!trimmedName) {
      toast.error(t("validation.nameRequired"));
      return;
    }

    if (externalId.trim().length > 128) {
      toast.error(t("validation.externalIdTooLong"));
      return;
    }

    if (!personTypeId) {
      toast.error(t("validation.typeRequired"));
      return;
    }

    if (!selectablePersonTypes.some((type) => type.id === personTypeId)) {
      toast.error(t("validation.typeDeleted"));
      return;
    }

    if (images.length === 0) {
      toast.error(t("validation.imagesRequired"));
      return;
    }

    const newUploadBytes = images.reduce((total, image) => total + (image.file?.size ?? 0), 0);
    if (newUploadBytes > MAX_TOTAL_NEW_REFERENCE_UPLOAD_BYTES) {
      toast.error(tBrand("uploadErrors.totalTooLarge"));
      return;
    }

    setIsSaving(true);
    try {
      let submitImages = images;
      try {
        submitImages = await uploadLocalDraftImages(images);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t("uploadErrors.imageLoadFailed"));
        return;
      }

      const formData = new FormData();
      if (mode === "edit" && person) {
        formData.append("id", String(person.id));
      }
      formData.append("externalId", externalId.trim());
      formData.append("name", trimmedName);
      formData.append("personTypeId", String(personTypeId));
      formData.append("tagIds", JSON.stringify(selectedTagIds));
      formData.append("notes", notes.trim());
      formData.append(
        "existingImageIds",
        JSON.stringify(
          submitImages
            .map((image) => image.existingImageId)
            .filter((imageId): imageId is string => Boolean(imageId)),
        ),
      );
      formData.append(
        "assetLibraryUploadedImages",
        JSON.stringify(
          submitImages
            .map((image) => image.assetLibraryUploadedImage)
            .filter(
              (
                value,
              ): value is {
                objectKey: string;
                mimeType: string;
                size: number;
                name: string;
              } => Boolean(value),
            ),
        ),
      );

      const result =
        mode === "create"
          ? await createAssetPersonAction(formData)
          : await updateAssetPersonAction(formData);

      if (!result.success) {
        toast.error(result.message);
        return;
      }

      onSaved(result.data.person);
      onOpenChange(false);
      toast.success(
        mode === "create" ? t("createProcessingSuccess") : t("updateProcessingSuccess"),
      );
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] w-[750px] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-[16px] p-0 shadow-lg">
        <DialogHeader className="h-14 justify-center gap-0 px-5 py-4">
          <DialogTitle className="text-[16px] leading-6 font-semibold text-basic-9">
            {mode === "create" ? t("dialog.titleCreate") : t("dialog.titleEdit")}
          </DialogTitle>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="space-y-4 px-5 pt-0 pb-3">
            <div className="grid gap-4 md:grid-cols-2">
              <div className="flex flex-col gap-2">
                <label className="h-[22px] text-[14px] leading-[22px] font-normal text-basic-8">
                  {t("dialog.personNameLabel")}
                </label>
                <Input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t("dialog.personNamePlaceholder")}
                  className="h-8 w-full rounded-[6px] border border-basic-4 px-3 py-0 text-[14px] leading-[22px] font-normal placeholder:text-[14px] placeholder:leading-[22px] placeholder:font-normal placeholder:text-basic-5"
                />
              </div>

              <div className="flex flex-col gap-2">
                <label className="h-[22px] text-[14px] leading-[22px] font-normal text-basic-8">
                  {t("dialog.personTypeLabel")}
                </label>
                <PersonTypeSelect
                  value={personTypeId}
                  onChange={setPersonTypeId}
                  types={selectablePersonTypes}
                  usedTypeIds={usedPersonTypeIds}
                  canCreateAndReorder={isAdmin}
                  onTypesChange={(nextSelectable) => {
                    const hidden = personTypes.filter(
                      (item) => !selectablePersonTypes.some((s) => s.id === item.id),
                    );
                    onPersonTypesChange([...nextSelectable, ...hidden]);
                  }}
                  onTypeRenamed={onPersonTypeRenamed}
                  onTypeDeleted={onPersonTypeDeleted}
                  fallbackType={fallbackType}
                  disabled={isSaving}
                  triggerClassName="h-8 w-full rounded-[6px] border border-basic-4 px-3 py-0 text-[14px] leading-[22px] font-normal"
                />
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <label className="h-[22px] text-[14px] leading-[22px] font-normal text-basic-8">
                {t("dialog.externalIdLabel")}
                <span className="ml-2 text-[12px] leading-[16px] font-normal text-basic-5">
                  {t("dialog.notesOptional")}
                </span>
              </label>
              <Input
                value={externalId}
                onChange={(event) => setExternalId(event.target.value)}
                placeholder={t("dialog.externalIdPlaceholder")}
                maxLength={128}
                className="h-8 w-full rounded-[6px] border border-basic-4 px-3 py-0 font-mono text-[13px] leading-[22px] font-normal placeholder:font-sans placeholder:text-[13px] placeholder:leading-[22px] placeholder:font-normal placeholder:text-basic-5"
              />
            </div>

            <div className="space-y-2">
              <div className="space-y-1">
                <label className="h-[22px] text-[14px] leading-[22px] font-normal text-basic-8">
                  {t("dialog.personImagesLabel")}
                </label>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept="image/*,.svg"
                multiple
                className="hidden"
                onChange={handleSelectImages}
              />

              <div className="flex flex-wrap gap-2">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      disabled={isSaving || isSelectingAssets}
                      className="relative flex h-[104px] w-[104px] flex-col items-center justify-center rounded-[6px] border border-basic-4 border-dashed bg-basic-1 px-2 py-10 text-basic-8 transition-colors hover:border-primary-5 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <span className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2">
                        <Plus className="h-[14px] w-[14px]" />
                        <span className="text-[14px] leading-[22px] font-normal">
                          {t("dialog.uploadImage")}
                        </span>
                      </span>
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="start"
                    className="flex min-w-[180px] flex-col gap-[2px] rounded-[8px] border border-basic-3 p-1"
                  >
                    <DropdownMenuItem
                      onClick={() => fileInputRef.current?.click()}
                      className="h-8 gap-2 rounded-[6px] px-[10px] py-[5px] text-[14px] leading-[22px] font-normal text-basic-8 hover:bg-primary-1 focus:bg-primary-1 data-[highlighted]:bg-primary-1"
                    >
                      <span
                        aria-hidden="true"
                        className="block h-[14px] w-[14px] shrink-0 bg-current [mask-image:url('/Icon/export.svg')] [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain]"
                      />
                      <span>{t("dialog.uploadLocal")}</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => void handleSelectImagesFromAssetLibrary()}
                      className="h-8 gap-2 rounded-[6px] px-[10px] py-[5px] text-[14px] leading-[22px] font-normal text-basic-8 hover:bg-primary-1 focus:bg-primary-1 data-[highlighted]:bg-primary-1"
                    >
                      <span
                        aria-hidden="true"
                        className="block h-[14px] w-[14px] shrink-0 bg-current [mask-image:url('/Icon/Image.svg')] [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain]"
                      />
                      <span>{t("dialog.uploadFromLibrary")}</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>

                {images.map((image) => (
                  <div
                    key={image.id}
                    className="group relative h-[104px] w-[104px] cursor-pointer overflow-hidden rounded-[6px] border border-basic-4 bg-basic-1"
                  >
                    {image.existingImageId ? (
                      <SignedPersonImage
                        imageId={image.existingImageId}
                        signedUrl={image.signedUrl!}
                        signedUrlExpiresAt={image.signedUrlExpiresAt!}
                        alt={image.name}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <img
                        src={image.previewUrl}
                        alt={image.name}
                        className="h-full w-full object-cover"
                      />
                    )}
                    <div className="absolute inset-0 flex items-center justify-center bg-black/45 opacity-0 transition-opacity group-hover:opacity-100">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          aria-label={t("dialog.previewImage")}
                          onClick={() => setPreviewImage(image)}
                          className="inline-flex h-4 w-4 items-center justify-center opacity-90 transition-opacity hover:opacity-100"
                        >
                          <img src="/Icon/View.svg" alt="" className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          aria-label={t("dialog.closePreview")}
                          onClick={() => removeImage(image.id)}
                          className="inline-flex h-4 w-4 items-center justify-center opacity-90 transition-opacity hover:opacity-100"
                        >
                          <span
                            aria-hidden="true"
                            className="block h-4 w-4 shrink-0 bg-white [mask-image:url('/Icon/Delete.svg')] [mask-position:center] [mask-repeat:no-repeat] [mask-size:100%_100%]"
                          />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="mt-3 flex items-start gap-[10px] rounded-[8px] border border-primary-5 bg-primary-1 px-3 py-[14px] text-[12px] leading-[16px] font-normal text-basic-8">
                <p className="text-[12px] leading-[16px] font-normal text-basic-8">
                  💡 <span className="font-semibold">{t("dialog.uploadHintTitle")}</span>
                  {t("dialog.uploadHint")}
                </p>
              </div>
            </div>

            <div className="mt-4 flex flex-col gap-2">
              <div className="space-y-1">
                <label className="h-[22px] text-[14px] leading-[22px] font-normal text-basic-8">
                  {t("dialog.linkedTagsLabel")}
                </label>
                <div className="flex items-center justify-between gap-3">
                  <p className="text-[12px] leading-[16px] font-normal text-basic-5">
                    {t("dialog.linkedTagsHint")}
                  </p>
                  <button
                    type="button"
                    onClick={() =>
                      dispatchMuseDAMClientAction("goto", {
                        url: "/home/dashboard/tag",
                        target: "_blank",
                      })
                    }
                    className="inline-flex items-center gap-1 text-[12px] leading-[16px] font-normal text-primary-6 transition-opacity hover:opacity-80"
                  >
                    <TagsIcon />
                    {t("dialog.manageTags")}
                  </button>
                </div>
              </div>
              <DialogTagSelector
                tags={tags}
                selectedTagIds={selectedTagIds}
                onChange={setSelectedTagIds}
                collapsedUntilFocus
                dialogOpen={open}
              />
            </div>

            <div className="mt-4 space-y-2">
              <label className="mb-2 block h-[22px] text-[14px] leading-[22px] font-normal text-basic-8">
                {t("dialog.notesLabel")}
                <span className="ml-2 text-[12px] leading-[16px] font-normal text-basic-5">
                  {t("dialog.notesOptional")}
                </span>
              </label>
              <Textarea
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                placeholder={t("dialog.notesPlaceholder")}
                className="h-[60px] rounded-[6px] border border-basic-4 px-4 py-2"
              />
            </div>
          </div>
        </div>

        <DialogFooter className="min-h-16 gap-[10px] px-5 py-4">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={isSaving}
            className="h-8 w-20 rounded-[6px] border border-basic-4 px-3 py-1"
          >
            {t("dialog.cancel")}
          </Button>
          <Button
            type="button"
            onClick={handleSubmit}
            disabled={isSubmitDisabled}
            className="h-8 w-20 rounded-[6px] border border-primary-6 px-3 py-1 hover:border-primary-7"
          >
            {isSaving ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t("dialog.saving")}
              </>
            ) : mode === "create" ? (
              t("dialog.confirm")
            ) : (
              t("dialog.save")
            )}
          </Button>
        </DialogFooter>
      </DialogContent>

      <Dialog
        open={Boolean(previewImage)}
        onOpenChange={(nextOpen) => !nextOpen && setPreviewImage(null)}
      >
        <DialogContent
          showCloseButton={false}
          className="max-h-[90vh] w-auto max-w-[90vw] overflow-visible border-none bg-transparent p-0 shadow-none"
        >
          <DialogTitle className="sr-only">
            {previewImage ? `${previewImage.name} preview` : "Image preview"}
          </DialogTitle>
          {previewImage ? (
            <div className="relative inline-flex">
              <DialogClose className="absolute top-3 right-3 z-10 inline-flex h-8 w-8 items-center justify-center rounded-full bg-black/60 text-white transition-colors hover:bg-black/75">
                <X className="size-4" />
                <span className="sr-only">Close preview</span>
              </DialogClose>
              <img
                src={previewImage.previewUrl}
                alt={previewImage.name}
                className="block max-h-[90vh] max-w-[90vw] rounded-[8px] object-contain"
              />
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </Dialog>
  );
}
