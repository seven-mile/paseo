import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentAttachment, UserMessageAttachmentSummary } from "@getpaseo/protocol/messages";
import {
  countLocalMessageAttachments,
  getAgentAttachmentPillContent,
  getAttachmentSummaryPillContent,
} from "@/attachments/attachment-pill-content";
import { getSentWorkspaceFileSubtitle } from "@/attachments/workspace-file";
import { useDaemonUploadedImages } from "@/attachments/use-daemon-uploaded-image";
import { CompactAttachments, type AttachmentEntry } from "@/components/compact-attachments";
import { contentEntry, fileKind, imageEntry } from "@/components/compact-attachments/entries";
import type { DaemonUploadedImageAttachment, UserMessageImageAttachment } from "@/types/stream";

function isDaemonUpload(image: UserMessageImageAttachment): image is DaemonUploadedImageAttachment {
  return image.storageType === "daemon-upload";
}

/** A sent message's images and attachments: see `CompactAttachments`. */
export function CompactMessageAttachments({
  images,
  attachments,
  client,
  serverId,
  availableWidth,
  summaries,
}: {
  images: readonly UserMessageImageAttachment[];
  attachments: readonly AgentAttachment[];
  /**
   * Swarm fork: the daemon's record of what the message carried, shown when this client has no
   * local copy: mail from a Swarm seat, or a message sent from another client or before a reload.
   */
  summaries?: readonly UserMessageAttachmentSummary[];
  client?: DaemonClient | null;
  serverId?: string;
  /** The room the line has inside the message's bubble; null until it is measured. */
  availableWidth: number | null;
}) {
  const { t } = useTranslation();
  const shownSummaries = useMemo(
    () =>
      summaries && countLocalMessageAttachments({ images, attachments }) === 0 ? summaries : [],
    [attachments, images, summaries],
  );
  // An image the host kept reads like a daemon upload: a file at a host path.
  const keptImages = useMemo(() => shownSummaries.flatMap(keptImage), [shownSummaries]);
  const uploads = useMemo(
    () => [...images.filter(isDaemonUpload), ...keptImages],
    [images, keptImages],
  );
  const downloaded = useDaemonUploadedImages({ images: uploads, client, serverId });
  const entries = useMemo(() => {
    const downloadedById = new Map(uploads.map((upload, i) => [upload.id, downloaded[i]]));
    const openLabel = t("composer.attachments.openImage");
    const untitled = t("composer.attachments.untitledImage");
    const imageEntries = [...images, ...keptImages].map((image): AttachmentEntry => {
      const metadata = isDaemonUpload(image) ? (downloadedById.get(image.id) ?? null) : image;
      return imageEntry({
        key: `image:${image.id}`,
        metadata,
        fileName: image.fileName,
        mimeType: image.mimeType,
        untitled,
        open: metadata ? { type: "image", metadata } : null,
        openLabel,
        onRemove: null,
        removeLabel: "",
      });
    });
    const attachmentEntries = attachments.map((attachment, index) =>
      sentAttachmentEntry(attachment, index, t),
    );
    const summaryEntries = shownSummaries.flatMap((summary, index) =>
      keptImage(summary).length > 0 ? [] : [summaryEntry(summary, index, t)],
    );
    return [...imageEntries, ...attachmentEntries, ...summaryEntries];
  }, [attachments, downloaded, images, keptImages, shownSummaries, t, uploads]);
  return <CompactAttachments entries={entries} availableWidth={availableWidth} />;
}

function keptImage(summary: UserMessageAttachmentSummary): DaemonUploadedImageAttachment[] {
  if (summary.type !== "image" || !summary.path) return [];
  return [
    {
      id: `kept:${summary.path}`,
      path: summary.path,
      fileName: summary.fileName ?? "",
      mimeType: summary.mimeType ?? "image/png",
      size: summary.size ?? 0,
      storageType: "daemon-upload",
    },
  ];
}

function summaryEntry(
  summary: UserMessageAttachmentSummary,
  index: number,
  t: TFunction,
): AttachmentEntry {
  const content = getAttachmentSummaryPillContent(summary, t);
  const name = summary.path ?? summary.url ?? summary.fileName ?? summary.title ?? "";
  return contentEntry({
    key: `summary:${summary.type}:${name}:${index}`,
    content,
    open: null,
    openLabel: content.title,
    onRemove: null,
    removeLabel: "",
  });
}

function sentAttachmentEntry(
  attachment: AgentAttachment,
  index: number,
  t: TFunction,
): AttachmentEntry {
  const pill = getAgentAttachmentPillContent(attachment, t);
  const key = `${attachment.type}:${"number" in attachment ? attachment.number : index}`;
  const closed = { open: null, openLabel: pill.title, onRemove: null, removeLabel: "" };
  // A workspace file reads as it did in the draft: its type, with its path for the list.
  const path = attachment.type === "text" ? getSentWorkspaceFileSubtitle(attachment) : null;
  if (path) {
    const kind = fileKind(pill.title);
    const type = kind.type === "file" ? kind.fileType : "";
    return contentEntry({ key, content: { ...pill, subtitle: path }, type, kind, ...closed });
  }
  if (attachment.type === "text") {
    const type = attachment.externalResource?.identifier.trim();
    return contentEntry({ key, content: pill, type, ...closed });
  }
  const kind =
    attachment.type === "uploaded_file"
      ? fileKind(pill.title, pill.subtitle)
      : { type: "other" as const, name: pill.title };
  return contentEntry({ key, content: pill, kind, ...closed });
}
