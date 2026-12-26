import { uploadFileToChannel } from "../telegram/uploader";
import { useFileStore } from "../../stores/fileStore";
import { useTransferStore } from "../../stores/transferStore";
import { DriveFile, DriveFolder } from "../../types";

export interface FileWithPath {
  file: File;
  /** Relative path including filename, e.g. "MyFolder/sub/file.txt" or "file.txt" */
  relativePath: string;
}

/**
 * Extracts files with relative paths from an HTMLInputElement FileList.
 */
export function extractFilesFromInput(fileList: FileList): FileWithPath[] {
  return Array.from(fileList).map((file) => ({
    file,
    relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
  }));
}

/**
 * Recursively reads a FileSystemEntry (file or directory) into FileWithPath items.
 */
async function readEntry(entry: FileSystemEntry, parentPath = ""): Promise<FileWithPath[]> {
  if (entry.isFile) {
    const fileEntry = entry as FileSystemFileEntry;
    const file = await new Promise<File>((resolve, reject) => {
      fileEntry.file(resolve, reject);
    });
    const relativePath = parentPath ? `${parentPath}/${file.name}` : file.name;
    return [{ file, relativePath }];
  }

  if (entry.isDirectory) {
    const dirEntry = entry as FileSystemDirectoryEntry;
    const reader = dirEntry.createReader();
    const entries: FileSystemEntry[] = [];

    // readEntries may return batches of up to 100 entries; loop until empty
    while (true) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => {
        reader.readEntries(resolve, reject);
      });
      if (batch.length === 0) break;
      entries.push(...batch);
    }

    const dirPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
    const nested = await Promise.all(entries.map((child) => readEntry(child, dirPath)));
    return nested.flat();
  }

  return [];
}

/**
 * Extracts files with relative paths from a drag-and-drop DataTransfer,
 * traversing dropped folders via webkitGetAsEntry when available.
 */
export async function extractFilesFromDataTransfer(
  dataTransfer: DataTransfer
): Promise<FileWithPath[]> {
  const items = dataTransfer.items;
  if (items && items.length > 0) {
    const entries: FileSystemEntry[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === "file" && typeof item.webkitGetAsEntry === "function") {
        const entry = item.webkitGetAsEntry();
        if (entry) entries.push(entry);
      }
    }

    if (entries.length > 0) {
      const results = await Promise.all(entries.map((entry) => readEntry(entry)));
      return results.flat();
    }
  }

  return Array.from(dataTransfer.files).map((file) => ({
    file,
    relativePath: file.name,
  }));
}

interface UploadWithFoldersParams {
  channelId: string;
  items: FileWithPath[];
  baseFolderId: string | null;
  createFolder: (
    channelId: string,
    name: string,
    isPinned?: boolean,
    parentId?: string | null,
    deferSave?: boolean
  ) => Promise<DriveFolder>;
  addFile: (channelId: string, file: DriveFile, deferSave?: boolean) => Promise<void>;
  addTransfer: (transfer: {
    id: string;
    name: string;
    size: number;
    transferred: number;
    type: "upload" | "download";
  }) => void;
  updateProgress: (id: string, progress: number, transferred: number) => void;
  setStatus: (id: string, status: "active" | "completed" | "error", error?: string) => void;
}

/**
 * Uploads files while recreating any nested folder hierarchy under `baseFolderId`.
 */
export async function uploadFilesWithFolders({
  channelId,
  items,
  baseFolderId,
  createFolder,
  addFile,
  addTransfer,
  updateProgress,
  setStatus,
}: UploadWithFoldersParams): Promise<void> {
  // Cache of "parentId::folderName" -> folderId to avoid duplicate creations
  const folderCache = new Map<string, string>();
  let hasUnsavedChanges = false;
  let uploadedSinceSave = 0;

  const ensureFolder = async (
    name: string,
    parentId: string | null
  ): Promise<string> => {
    const cacheKey = `${parentId ?? "root"}::${name}`;
    const cached = folderCache.get(cacheKey);
    if (cached) return cached;

    const existing = useFileStore
      .getState()
      .folders.find(
        (f) => !f.isDeleted && f.parentId === parentId && f.name === name
      );
    if (existing) {
      folderCache.set(cacheKey, existing.id);
      return existing.id;
    }

    const created = await createFolder(channelId, name, false, parentId, true);
    folderCache.set(cacheKey, created.id);
    hasUnsavedChanges = true;
    return created.id;
  };

  try {
    // Pre-create all needed folders first so the UI shows the full tree immediately
    const resolvedTargets: { file: File; relativePath: string; targetFolderId: string | null }[] = [];
    for (const { file, relativePath } of items) {
      const parts = relativePath.split(/[\\/]/).filter(Boolean);
      const dirParts = parts.length > 1 ? parts.slice(0, -1) : [];

      let targetFolderId = baseFolderId;
      for (const dirName of dirParts) {
        targetFolderId = await ensureFolder(dirName, targetFolderId);
      }
      resolvedTargets.push({ file, relativePath, targetFolderId });
    }

    if (hasUnsavedChanges) {
      await useFileStore.getState().saveIndex(channelId);
      hasUnsavedChanges = false;
    }

    for (const { file, relativePath, targetFolderId } of resolvedTargets) {
      const transferId = `up_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      addTransfer({
        id: transferId,
        name: file.name,
        size: file.size,
        transferred: 0,
        type: "upload",
      });

      try {
        const driveFile = await uploadFileToChannel(
          channelId,
          file,
          targetFolderId,
          (progress) => {
            updateProgress(transferId, progress.percentage, progress.bytesUploaded);
          },
          () => useTransferStore.getState().isCancelled(transferId)
        );

        if (useTransferStore.getState().isCancelled(transferId)) {
          continue;
        }

        await addFile(channelId, driveFile, true);
        setStatus(transferId, "completed");
        hasUnsavedChanges = true;
        uploadedSinceSave++;

        if (uploadedSinceSave >= 5) {
          await useFileStore.getState().saveIndex(channelId);
          hasUnsavedChanges = false;
          uploadedSinceSave = 0;
        }
      } catch (err: any) {
        console.error("[FolderUpload] Upload error for", relativePath, err);
        setStatus(transferId, "error", err.message || "Upload failed");
      }
    }
  } finally {
    if (hasUnsavedChanges) {
      await useFileStore.getState().saveIndex(channelId);
    }
  }
}
