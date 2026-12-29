import { lazy } from "react";
import type { BookJourneyActions } from "./BookJourney";
import type { BookMetadataPatch } from "./BookMetadataDialog";
import type { BookRemoveDialogProps } from "./BookRemoveDialog";
import type { FolderImportDialogProps } from "./FolderImportDialog";
import type { CoReadingDownloadProgress, ShelfBook, ShelfGroup } from "@/ports/types";

const BookActionSheet = lazy(() =>
  import("./BookActionSheet").then((module) => ({ default: module.BookActionSheet })),
);
const BookDetailSheet = lazy(() =>
  import("./BookDetailSheet").then((module) => ({ default: module.BookDetailSheet })),
);
const BookMetadataDialog = lazy(() =>
  import("./BookMetadataDialog").then((module) => ({ default: module.BookMetadataDialog })),
);
const BookRemoveDialog = lazy(() =>
  import("./BookRemoveDialog").then((module) => ({ default: module.BookRemoveDialog })),
);
const FolderImportDialog = lazy(() =>
  import("./FolderImportDialog").then((module) => ({ default: module.FolderImportDialog })),
);
const GroupManagerDialog = lazy(() =>
  import("./GroupManagerDialog").then((module) => ({ default: module.GroupManagerDialog })),
);

export function BookshelfOverlays({
  activeMenuBook,
  detailBook,
  editBook,
  groupDialogOpen,
  groupTargetIds,
  groups,
  onCloseActions,
  onCloseDetail,
  onCloseEdit,
  onCloseGroups,
  onOpenBook,
  onOpenBookAtLocation,
  onLoadBookJourney,
  onOpenDetail,
  onEditMetadata,
  onManageGroups,
  onSubmitToCoReading,
  onDownload,
  onRelink,
  onToggleFinished,
  onResetProgress,
  onRequestRemove,
  removeDialogBooks,
  byosConnected,
  canWithdrawCoReading,
  removeBusy,
  onCloseRemove,
  onConfirmRemove,
  folderScanPreview,
  onCloseFolderScanPreview,
  onConfirmFolderScan,
  onSaveMetadata,
  onCreateGroup,
  onDeleteGroup,
  onAssignGroup,
  downloadStates,
}: BookJourneyActions &
  Readonly<{
    downloadStates?: Readonly<Record<string, CoReadingDownloadProgress>>;
    activeMenuBook: ShelfBook | null;
    detailBook: ShelfBook | null;
    editBook: ShelfBook | null;
    groupDialogOpen: boolean;
    groupTargetIds: readonly string[] | null;
    groups: readonly ShelfGroup[];
    onCloseActions: () => void;
    onCloseDetail: () => void;
    onCloseEdit: () => void;
    onCloseGroups: () => void;
    onOpenBook: (book: ShelfBook) => void;
    onOpenDetail: () => void;
    onEditMetadata: () => void;
    onManageGroups: () => void;
    onSubmitToCoReading?: (book: ShelfBook) => void;
    onDownload: (book: ShelfBook) => Promise<void>;
    onRelink: (book: ShelfBook) => Promise<void>;
    onToggleFinished: (book: ShelfBook) => Promise<void>;
    onResetProgress: (book: ShelfBook) => Promise<void>;
    onRequestRemove: (book: ShelfBook) => void;
    removeDialogBooks: readonly ShelfBook[] | null;
    byosConnected: boolean;
    canWithdrawCoReading: boolean;
    removeBusy: boolean;
    onCloseRemove: () => void;
    onConfirmRemove: BookRemoveDialogProps["onConfirm"];
    folderScanPreview: FolderImportDialogProps["preview"];
    onCloseFolderScanPreview: FolderImportDialogProps["onClose"];
    onConfirmFolderScan: FolderImportDialogProps["onConfirm"];
    onSaveMetadata: (book: ShelfBook, patch: BookMetadataPatch) => Promise<void>;
    onCreateGroup: (name: string) => Promise<void>;
    onDeleteGroup: (id: string) => Promise<void>;
    onAssignGroup: (bookIds: readonly string[], groupId: string | null) => Promise<void>;
  }>) {
  const actionsFor = (book: ShelfBook) => ({
    book,
    onEditMetadata,
    onManageGroups,
    ...(onSubmitToCoReading ? { onSubmitToCoReading: () => onSubmitToCoReading(book) } : {}),
    onDownload: () => onDownload(book),
    onRelink: () => onRelink(book),
    onToggleFinished: () => onToggleFinished(book),
    onResetProgress: () => onResetProgress(book),
    onRemove: () => onRequestRemove(book),
    removeBusy,
  });

  if (removeDialogBooks && removeDialogBooks.length > 0) {
    return (
      <BookRemoveDialog
        open
        books={removeDialogBooks}
        byosConnected={byosConnected}
        canWithdrawCoReading={canWithdrawCoReading}
        busy={removeBusy}
        onClose={onCloseRemove}
        onConfirm={onConfirmRemove}
      />
    );
  }
  if (folderScanPreview) {
    return (
      <FolderImportDialog
        preview={folderScanPreview}
        onClose={onCloseFolderScanPreview}
        onConfirm={onConfirmFolderScan}
      />
    );
  }
  if (activeMenuBook) {
    return (
      <BookActionSheet
        {...actionsFor(activeMenuBook)}
        {...(downloadStates ? { downloadStates } : {})}
        open
        onClose={onCloseActions}
        onOpenDetail={onOpenDetail}
      />
    );
  }
  if (detailBook) {
    return (
      <BookDetailSheet
        {...actionsFor(detailBook)}
        onClose={onCloseDetail}
        onOpenBook={onOpenBook}
        onOpenBookAtLocation={onOpenBookAtLocation}
        onLoadBookJourney={onLoadBookJourney}
      />
    );
  }
  if (editBook) {
    return (
      <BookMetadataDialog
        book={editBook}
        onClose={onCloseEdit}
        onSave={(patch) => onSaveMetadata(editBook, patch)}
      />
    );
  }
  if (groupDialogOpen) {
    return (
      <GroupManagerDialog
        open
        groups={groups}
        selectedIds={groupTargetIds}
        onClose={onCloseGroups}
        onCreateGroup={onCreateGroup}
        onDeleteGroup={onDeleteGroup}
        onAssignGroup={onAssignGroup}
      />
    );
  }
  return null;
}
