'use client';

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ChevronRight,
  Download,
  Eye,
  FilePenLine,
  FileText,
  Folder,
  FolderPlus,
  Loader2,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import {
  SortableTableHead,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { sortVaultEntries } from '@/lib/files/vaultSort';
import NotePreviewDrawer from '@/components/files/NotePreviewDrawer';
import FilePreviewDrawer from '@/components/files/FilePreviewDrawer';

const PREVIEWABLE_EXTENSIONS = [
  '.md',
  '.markdown',
  '.txt',
  '.csv',
  '.json',
  '.html',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
];

function isMarkdownName(name) {
  return /\.(md|markdown)$/i.test(name);
}

function isPreviewableName(name) {
  const lower = name.toLowerCase();
  return PREVIEWABLE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1073741824).toFixed(2)} GB`;
}

function formatWhen(iso) {
  if (!iso) return '—';
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '—';
  const days = Math.floor((Date.now() - then) / 86400000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

/**
 * Vault explorer for the /files page: breadcrumb navigation over the vault
 * with a sortable table (Name / Modified / Size; directories pinned first).
 * Clicking a file opens the preview drawer — .md via NotePreviewDrawer,
 * other text/images via FilePreviewDrawer against /api/vault/download.
 * Management actions: upload (button or drag-drop into the current folder),
 * create folder, and delete file/folder (two-step inline confirm).
 */
export default function VaultBrowser() {
  const [cwd, setCwd] = useState('');
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [sort, setSort] = useState({ key: 'name', dir: 'asc' });
  const [notePath, setNotePath] = useState(null);
  const [filePath, setFilePath] = useState(null);
  const [uploads, setUploads] = useState([]);
  const [dragOver, setDragOver] = useState(false);
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [folderCreating, setFolderCreating] = useState(false);
  const [pendingDelete, setPendingDelete] = useState(null);
  const [deletingPath, setDeletingPath] = useState(null);
  const fileInputRef = useRef(null);
  const newFolderInputRef = useRef(null);
  const dragDepthRef = useRef(0);

  const fetchDirectory = useCallback(async (dirPath) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/vault/files?path=${encodeURIComponent(dirPath)}`,
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load directory');
      setEntries(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchDirectory(cwd);
  }, [cwd, fetchDirectory]);

  const sorted = useMemo(
    () => sortVaultEntries(entries, sort),
    [entries, sort],
  );

  const toggleSort = (key) => {
    setSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: key === 'modified' ? 'desc' : 'asc' },
    );
  };

  const openFile = (entry) => {
    if (isMarkdownName(entry.name)) setNotePath(entry.path);
    else if (isPreviewableName(entry.name)) setFilePath(entry);
    // Non-previewable binaries: use the download link instead.
  };

  const uploadFiles = useCallback(
    async (fileList) => {
      const files = Array.from(fileList || []);
      if (!files.length) return;
      const uploadId = Date.now();
      const tracked = files.map((file, index) => ({
        id: `${uploadId}-${index}`,
        name: file.name,
        size: file.size,
        status: 'uploading',
      }));
      setUploads((prev) => [...prev, ...tracked]);

      await Promise.all(
        files.map(async (file, index) => {
          const entryId = tracked[index].id;
          try {
            const form = new FormData();
            form.append('file', file);
            const res = await fetch(
              `/api/vault/upload?path=${encodeURIComponent(cwd)}`,
              { method: 'POST', body: form },
            );
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Upload failed');
            setUploads((prev) =>
              prev.map((item) =>
                item.id === entryId ? { ...item, status: 'done' } : item,
              ),
            );
          } catch (err) {
            setUploads((prev) =>
              prev.map((item) =>
                item.id === entryId
                  ? { ...item, status: 'error', error: err.message }
                  : item,
              ),
            );
          }
        }),
      );

      // Refresh listing; drop finished entries after a beat.
      await fetchDirectory(cwd);
      setTimeout(() => {
        setUploads((prev) =>
          prev.filter((item) => !item.id.startsWith(String(uploadId))),
        );
      }, 6000);
    },
    [cwd, fetchDirectory],
  );

  const createFolder = async (event) => {
    event.preventDefault();
    const name = newFolderName.trim().replace(/[\\/:*?"<>|]/g, ' ').trim();
    if (!name || folderCreating) return;
    setFolderCreating(true);
    setError(null);
    try {
      const target = cwd ? `${cwd}/${name}` : name;
      const res = await fetch('/api/vault/mkdir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: target }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to create folder');
      setNewFolderName('');
      setShowNewFolder(false);
      await fetchDirectory(cwd);
    } catch (err) {
      setError(err.message);
    } finally {
      setFolderCreating(false);
    }
  };

  const deleteEntry = async (entry) => {
    setPendingDelete(null);
    setDeletingPath(entry.path);
    setError(null);
    try {
      const res = await fetch(
        `/api/vault/entry?path=${encodeURIComponent(entry.path)}`,
        { method: 'DELETE' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to delete');
      await fetchDirectory(cwd);
    } catch (err) {
      setError(err.message);
    } finally {
      setDeletingPath(null);
    }
  };

  const onDrop = (event) => {
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    uploadFiles(event.dataTransfer?.files);
  };

  const breadcrumbs = cwd ? cwd.split('/').filter(Boolean) : [];
  // Modified/Size columns collapse below the sm breakpoint (mobile keeps Name + actions).
  const hideOnMobile = (key) =>
    key === 'modified' || key === 'size' ? 'hidden sm:table-cell' : '';

  return (
    <div
      className="flex flex-col gap-3"
      onDragEnter={(event) => {
        event.preventDefault();
        dragDepthRef.current += 1;
        if (event.dataTransfer?.types?.includes('Files')) setDragOver(true);
      }}
      onDragOver={(event) => event.preventDefault()}
      onDragLeave={(event) => {
        event.preventDefault();
        dragDepthRef.current -= 1;
        if (dragDepthRef.current <= 0) {
          dragDepthRef.current = 0;
          setDragOver(false);
        }
      }}
      onDrop={onDrop}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1 text-xs">
          <Button
            variant="ghost"
            className={cn(
              'h-7 px-2 text-xs',
              !cwd && 'bg-[var(--bg-hover)] text-[var(--text-primary)]',
            )}
            onClick={() => setCwd('')}
          >
            vault
          </Button>
          {breadcrumbs.map((part, index) => {
            const pathValue = breadcrumbs.slice(0, index + 1).join('/');
            return (
              <React.Fragment key={pathValue}>
                <ChevronRight
                  size={12}
                  className="text-[var(--text-tertiary)]"
                />
                <Button
                  variant="ghost"
                  className={cn(
                    'h-7 px-2 text-xs',
                    pathValue === cwd &&
                      'bg-[var(--bg-hover)] text-[var(--text-primary)]',
                  )}
                  onClick={() => setCwd(pathValue)}
                >
                  {part}
                </Button>
              </React.Fragment>
            );
          })}
        </div>
        <div className="flex-1" />
        {showNewFolder ? (
          <form onSubmit={createFolder} className="flex items-center gap-1.5">
            <Input
              ref={newFolderInputRef}
              autoFocus
              value={newFolderName}
              onChange={(event) => setNewFolderName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setShowNewFolder(false);
                  setNewFolderName('');
                }
              }}
              placeholder="Folder name"
              className="h-8 w-40 text-xs"
            />
            <Button
              type="submit"
              size="sm"
              disabled={!newFolderName.trim() || folderCreating}
            >
              {folderCreating ? (
                <Loader2 size={14} className="mr-1.5 animate-spin" />
              ) : (
                <FolderPlus size={14} className="mr-1.5" />
              )}
              Create
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              aria-label="Cancel new folder"
              onClick={() => {
                setShowNewFolder(false);
                setNewFolderName('');
              }}
            >
              <X size={14} />
            </Button>
          </form>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setShowNewFolder(true)}
            title={`New folder in /${cwd || 'vault'}`}
          >
            <FolderPlus size={14} className="mr-1.5" />
            New folder
          </Button>
        )}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => {
            uploadFiles(event.target.files);
            event.target.value = '';
          }}
        />
        <Button size="sm" onClick={() => fileInputRef.current?.click()}>
          <Upload size={14} className="mr-1.5" />
          Upload
        </Button>
        <Button
          variant="ghost"
          size="icon"
          onClick={() => fetchDirectory(cwd)}
          aria-label="Refresh"
          title="Refresh"
          className="h-8 w-8"
        >
          {loading ? (
            <Loader2 size={14} className="animate-spin" />
          ) : (
            <RefreshCw size={14} />
          )}
        </Button>
      </div>

      {uploads.length > 0 && (
        <div className="space-y-1 rounded-lg bg-[var(--surface-container-low)] p-2">
          {uploads.map((item) => (
            <div
              key={item.id}
              className="flex items-center gap-2 text-xs text-[var(--text-secondary)]"
            >
              {item.status === 'uploading' ? (
                <Loader2 size={12} className="animate-spin" />
              ) : item.status === 'done' ? (
                <Badge variant="secondary" className="text-[10px]">
                  done
                </Badge>
              ) : (
                <Badge variant="destructive" className="text-[10px]">
                  failed
                </Badge>
              )}
              <span className="min-w-0 flex-1 truncate">{item.name}</span>
              <span className="shrink-0">{formatBytes(item.size)}</span>
              {item.status === 'error' && (
                <span className="shrink-0 text-[var(--on-error-container)]">
                  {item.error}
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      <Card
        className={cn(
          'flex h-[62vh] flex-col transition',
          dragOver && 'ring-2 ring-[var(--accent)]',
        )}
      >
        <CardContent className="flex min-h-0 flex-1 flex-col p-2">
          {dragOver ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 border-2 border-dashed border-[var(--accent)]/40 text-sm text-[var(--text-secondary)]">
              <Upload size={22} />
              Drop files to upload to{' '}
              <span className="font-mono">/vault/{cwd}</span>
            </div>
          ) : loading && entries.length === 0 ? (
            <div className="space-y-2 p-1">
              {Array.from({ length: 6 }).map((_, index) => (
                <Skeleton key={index} className="h-9 w-full" />
              ))}
            </div>
          ) : error ? (
            <p className="rounded-lg bg-[var(--error-container)]/20 p-4 text-sm text-[var(--on-error-container)]">
              {error}
            </p>
          ) : sorted.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm text-[var(--text-secondary)]">
              <Upload size={20} className="text-[var(--text-tertiary)]" />
              <p>
                Empty directory. Drop files here, click <em>Upload</em>, or{' '}
                <em>New folder</em> to create one.
              </p>
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <Table>
                <TableHeader className="sticky top-0 z-10">
                  <TableRow className="hover:bg-transparent">
                    <SortableTableHead
                      direction={sort.key === 'name' ? sort.dir : null}
                      onClick={() => toggleSort('name')}
                    >
                      Name
                    </SortableTableHead>
                    <SortableTableHead
                      className={cn('w-28', hideOnMobile('modified'))}
                      direction={sort.key === 'modified' ? sort.dir : null}
                      onClick={() => toggleSort('modified')}
                    >
                      Modified
                    </SortableTableHead>
                    <SortableTableHead
                      className={cn('w-24 text-right', hideOnMobile('size'))}
                      direction={sort.key === 'size' ? sort.dir : null}
                      onClick={() => toggleSort('size')}
                    >
                      Size
                    </SortableTableHead>
                    <TableHead className="w-28 text-right">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sorted.map((entry) => (
                    <TableRow key={entry.path}>
                      <TableCell>
                        {entry.type === 'directory' ? (
                          <button
                            type="button"
                            onClick={() => setCwd(entry.path)}
                            className="flex w-full items-center gap-2 text-left text-sm hover:text-[var(--primary)]"
                          >
                            <Folder
                              size={15}
                              className="shrink-0 text-[var(--text-secondary)]"
                            />
                            <span className="truncate font-medium">
                              {entry.name}
                            </span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => openFile(entry)}
                            className={cn(
                              'flex w-full items-center gap-2 text-left text-sm',
                              isPreviewableName(entry.name)
                                ? 'hover:text-[var(--primary)]'
                                : 'cursor-default text-[var(--text-secondary)]',
                            )}
                            title={
                              isPreviewableName(entry.name)
                                ? `Preview ${entry.name}`
                                : `${entry.name} — use download`
                            }
                          >
                            {isMarkdownName(entry.name) ? (
                              <FilePenLine
                                size={15}
                                className="shrink-0 text-[var(--text-secondary)]"
                              />
                            ) : (
                              <FileText
                                size={15}
                                className="shrink-0 text-[var(--text-tertiary)]"
                              />
                            )}
                            <span className="truncate">{entry.name}</span>
                          </button>
                        )}
                      </TableCell>
                      <TableCell
                        className={cn(
                          'text-xs text-[var(--text-secondary)]',
                          hideOnMobile('modified'),
                        )}
                      >
                        {formatWhen(entry.modifiedAt)}
                      </TableCell>
                      <TableCell
                        className={cn(
                          'text-right text-xs text-[var(--text-secondary)]',
                          hideOnMobile('size'),
                        )}
                      >
                        {entry.type === 'directory' ? (
                          <Badge variant="outline" className="text-[10px]">
                            dir
                          </Badge>
                        ) : (
                          formatBytes(entry.size)
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-0.5">
                          {pendingDelete === entry.path ? (
                            <>
                              <Button
                                variant="destructive"
                                size="sm"
                                className="h-7 px-2 text-xs"
                                onClick={() => deleteEntry(entry)}
                                title={
                                  entry.type === 'directory'
                                    ? `Delete ${entry.name} and its contents`
                                    : `Delete ${entry.name}`
                                }
                              >
                                <Trash2 size={12} className="mr-1" />
                                Delete
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7"
                                aria-label="Cancel delete"
                                title="Cancel"
                                onClick={() => setPendingDelete(null)}
                              >
                                <X size={14} />
                              </Button>
                            </>
                          ) : (
                            <>
                              {entry.type === 'file' && (
                                <>
                                  {isPreviewableName(entry.name) && (
                                    <button
                                      type="button"
                                      onClick={() => openFile(entry)}
                                      aria-label={`Preview ${entry.name}`}
                                      title={`Preview ${entry.name}`}
                                      className="rounded p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-container-low)] hover:text-[var(--text-primary)]"
                                    >
                                      <Eye size={14} />
                                    </button>
                                  )}
                                  <a
                                    href={`/api/vault/download?path=${encodeURIComponent(entry.path)}`}
                                    download={entry.name}
                                    onClick={(event) => event.stopPropagation()}
                                    aria-label={`Download ${entry.name}`}
                                    title={`Download ${entry.name}`}
                                    className="rounded p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-container-low)] hover:text-[var(--text-primary)]"
                                  >
                                    <Download size={14} />
                                  </a>
                                </>
                              )}
                              <button
                                type="button"
                                disabled={deletingPath === entry.path}
                                onClick={() => setPendingDelete(entry.path)}
                                aria-label={`Delete ${entry.name}`}
                                title={
                                  entry.type === 'directory'
                                    ? `Delete ${entry.name} (and its contents)`
                                    : `Delete ${entry.name}`
                                }
                                className="rounded p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-container-low)] hover:text-[var(--error)] disabled:opacity-50"
                              >
                                {deletingPath === entry.path ? (
                                  <Loader2 size={14} className="animate-spin" />
                                ) : (
                                  <Trash2 size={14} />
                                )}
                              </button>
                            </>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {notePath && (
        <NotePreviewDrawer
          filepath={notePath}
          onClose={() => setNotePath(null)}
        />
      )}
      {filePath && (
        <FilePreviewDrawer
          file={filePath}
          downloadBase="/api/vault/download"
          subtitlePrefix="vault/"
          onClose={() => setFilePath(null)}
        />
      )}
    </div>
  );
}
