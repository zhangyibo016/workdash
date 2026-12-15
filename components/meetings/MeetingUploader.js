'use client';

import React, {
  useRef,
  useState,
  useCallback,
  useEffect,
  useMemo,
} from 'react';
import {
  CloudUpload,
  X,
  GripVertical,
  ArrowUp,
  ArrowDown,
  FileText,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  subscribeUpload,
  getUploadState,
  getServerUploadState,
  hasResumableUpload,
  startUpload,
  resumeUpload,
  discardUpload,
  resetUploadState,
} from './uploadStore';
import CalendarContextCard from './CalendarContextCard';

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function FileRow({ file, index, listLength, onMove, onRemove }) {
  return (
    <li className="flex items-center gap-2 rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)] px-2 py-1.5 text-xs">
      <GripVertical size={14} className="text-[var(--text-muted)]" />
      <span className="flex-1 truncate text-[var(--text-primary)]">
        {file.name}
      </span>
      <span className="text-[var(--text-muted)]">{formatBytes(file.size)}</span>
      <button
        type="button"
        onClick={() => onMove(index, -1)}
        disabled={index === 0}
        className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-30"
        aria-label="Move up"
      >
        <ArrowUp size={14} />
      </button>
      <button
        type="button"
        onClick={() => onMove(index, 1)}
        disabled={index >= listLength - 1}
        className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-30"
        aria-label="Move down"
      >
        <ArrowDown size={14} />
      </button>
      <button
        type="button"
        onClick={() => onRemove(index)}
        className="p-1 text-[var(--text-muted)] hover:text-[var(--error)]"
        aria-label="Remove"
      >
        <X size={14} />
      </button>
    </li>
  );
}

export default function MeetingUploader({ onJobCreated }) {
  const audioInputRef = useRef(null);
  const supplementaryInputRef = useRef(null);
  const [audioFiles, setAudioFiles] = useState([]);
  const [supplementaryFiles, setSupplementaryFiles] = useState([]);
  const [participantsText, setParticipantsText] = useState('');
  const [attendees, setAttendees] = useState([]);
  const [attendeesConfirmed, setAttendeesConfirmed] = useState(false);
  // Title from the matched calendar event (editable). Sent with the job so the
  // note is titled after the real meeting instead of a model guess.
  const [topicHint, setTopicHint] = useState('');
  const [calendarEvent, setCalendarEvent] = useState(null);
  const [subject, setSubject] = useState('');
  const [subjects, setSubjects] = useState([]);
  const [subjectsLoading, setSubjectsLoading] = useState(true);
  const [chunkConfig, setChunkConfig] = useState(null);

  const state = getUploadState();

  const recordedAt = useMemo(() => {
    const times = audioFiles
      .map((file) => file.lastModified)
      .filter((value) => Number.isFinite(value) && value > 0);
    if (!times.length) return null;
    return new Date(Math.min(...times));
  }, [audioFiles]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch('/api/meetings/uploads/config')
        .then((res) => res.json())
        .catch(() => null),
      fetch('/api/meetings/subjects')
        .then((res) => res.json())
        .then((data) => {
          if (!cancelled)
            setSubjects(Array.isArray(data.subjects) ? data.subjects : []);
        })
        .catch(() => {
          if (!cancelled) setSubjects([]);
        })
        .finally(() => {
          if (!cancelled) setSubjectsLoading(false);
        }),
    ]).then(([cfg]) => {
      if (!cancelled) setChunkConfig(cfg);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const totalBytes = [...audioFiles, ...supplementaryFiles].reduce(
    (sum, file) => sum + (file.size || 0),
    0,
  );

  const useChunked = !!chunkConfig && totalBytes >= chunkConfig.chunkThreshold;

  const moveAudio = useCallback((index, direction) => {
    setAudioFiles((current) => {
      const next = [...current];
      const target = index + direction;
      if (target < 0 || target >= next.length) return current;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }, []);

  const removeAudio = useCallback((index) => {
    setAudioFiles((current) => current.filter((_, i) => i !== index));
  }, []);

  const addAudioFiles = useCallback((files) => {
    setAudioFiles((current) => [...current, ...Array.from(files)]);
  }, []);

  const addSupplementaryFiles = useCallback((files) => {
    setSupplementaryFiles((current) => [...current, ...Array.from(files)]);
  }, []);

  const removeSupplementary = useCallback((index) => {
    setSupplementaryFiles((current) => current.filter((_, i) => i !== index));
  }, []);

  const uploading =
    state.status === 'uploading' || state.status === 'finalizing';

  const submit = async () => {
    if (!audioFiles.length || uploading) return;

    try {
      await startUpload({
        audioFiles,
        supplementaryFiles,
        participantsText,
        attendees,
        attendeesConfirmed,
        subject,
        topicHint,
        calendarEvent,
        chunkConfig,
        useChunked,
        onJobCreated,
      });
      setAudioFiles([]);
      setSupplementaryFiles([]);
      setParticipantsText('');
      setAttendees([]);
      setAttendeesConfirmed(false);
      setSubject('');
      setTopicHint('');
      setCalendarEvent(null);
      if (audioInputRef.current) audioInputRef.current.value = '';
      if (supplementaryInputRef.current)
        supplementaryInputRef.current.value = '';
    } catch (err) {
      // uploadStore already emitted the terminal state; nothing to do here.
    }
  };

  const resume = async () => {
    try {
      await resumeUpload(onJobCreated);
    } catch {
      // resumeUpload already updates state on error.
    }
  };

  const discard = async () => {
    await discardUpload();
    resetUploadState();
  };

  const resumable = hasResumableUpload();
  const done = state.status === 'done';
  const interrupted = state.status === 'interrupted';

  return (
    <div className="rounded-lg border border-dashed border-[var(--outline)] bg-[var(--surface-container-low)] p-4">
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 rounded-md bg-[var(--surface-container-highest)] p-2">
            <CloudUpload size={18} className="text-[var(--text-secondary)]" />
          </div>
          <div className="flex-1">
            <div className="text-sm font-semibold text-[var(--text-primary)]">
              Create Meeting Notes From Audio
            </div>
            <p className="text-xs text-[var(--text-secondary)]">
              Upload one or more audio files in order, plus optional
              supplementary documents.
            </p>
          </div>
        </div>

        <CalendarContextCard
          at={recordedAt}
          durationMs={60 * 60 * 1000}
          disabled={uploading}
          onApply={({ title, attendees: nextAttendees, event }) => {
            setAttendees(nextAttendees);
            setAttendeesConfirmed(true);
            setParticipantsText(nextAttendees.join('、'));
            if (title) setTopicHint(title);
            if (event) setCalendarEvent(event);
          }}
          onClear={() => {
            setAttendees([]);
            setAttendeesConfirmed(false);
            setParticipantsText('');
            setTopicHint('');
            setCalendarEvent(null);
          }}
        />

        <div className="space-y-2">
          <label className="text-xs font-medium text-[var(--text-primary)]">
            Meeting title (optional)
          </label>
          <input
            type="text"
            value={topicHint}
            onChange={(event) => setTopicHint(event.target.value)}
            placeholder="Defaults to the matched calendar event, then the transcript"
            disabled={uploading}
            className="w-full rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--primary)]"
          />
          <p className="text-[0.7rem] text-[var(--text-muted)]">
            Filled from the calendar when matched; edit to override it.
          </p>
        </div>

        <div className="space-y-2">
          <label className="text-xs font-medium text-[var(--text-primary)]">
            Subject (optional)
          </label>
          <select
            value={subject}
            onChange={(event) => setSubject(event.target.value)}
            disabled={uploading || subjectsLoading}
            className="w-full rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--primary)]"
          >
            <option value="">-- General meeting --</option>
            {subjects.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <p className="text-[0.68rem] text-[var(--text-muted)]">
            Picking a subject saves the note under Class Summary /{' '}
            {subject || '...'}.
          </p>
          {subject ? (
            <p className="text-[0.68rem] text-[var(--text-muted)]">
              If a recording-share task for this subject falls on the same day,
              the recording is submitted automatically (text fallback when ASR
              is unavailable).
            </p>
          ) : null}
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-2">
            <label className="text-xs font-medium text-[var(--text-primary)]">
              Audio files (merge order)
            </label>
            <input
              ref={audioInputRef}
              type="file"
              accept="audio/*"
              multiple
              onChange={(event) => {
                addAudioFiles(event.target.files);
                event.target.value = '';
              }}
              className="w-full text-xs"
              disabled={uploading}
            />
            {audioFiles.length > 0 && (
              <ul className="space-y-1">
                {audioFiles.map((file, index) => (
                  <FileRow
                    key={`${file.name}-${index}`}
                    file={file}
                    index={index}
                    listLength={audioFiles.length}
                    onMove={moveAudio}
                    onRemove={removeAudio}
                  />
                ))}
              </ul>
            )}
          </div>

          <div className="space-y-2">
            <label className="text-xs font-medium text-[var(--text-primary)]">
              Supplementary materials (optional)
            </label>
            <input
              ref={supplementaryInputRef}
              type="file"
              multiple
              onChange={(event) => {
                addSupplementaryFiles(event.target.files);
                event.target.value = '';
              }}
              className="w-full text-xs"
              disabled={uploading}
            />
            {supplementaryFiles.length > 0 && (
              <ul className="space-y-1">
                {supplementaryFiles.map((file, index) => (
                  <li
                    key={`${file.name}-${index}`}
                    className="flex items-center gap-2 rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)] px-2 py-1.5 text-xs"
                  >
                    <FileText size={14} className="text-[var(--text-muted)]" />
                    <span className="flex-1 truncate text-[var(--text-primary)]">
                      {file.name}
                    </span>
                    <span className="text-[var(--text-muted)]">
                      {formatBytes(file.size)}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeSupplementary(index)}
                      className="p-1 text-[var(--text-muted)] hover:text-[var(--error)]"
                      aria-label="Remove"
                    >
                      <X size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {state.status !== 'idle' &&
          state.status !== 'uploading' &&
          state.status !== 'finalizing' && (
            <div className="space-y-1.5">
              <div className="h-2 overflow-hidden rounded-full bg-[var(--surface-container-highest)]">
                <div
                  className="h-full rounded-full bg-blue-600 transition-all duration-200"
                  style={{ width: `${state.percent}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-[0.72rem] text-[var(--text-muted)]">
                <span>
                  {state.percent}% · {formatBytes(state.loaded)} /{' '}
                  {formatBytes(state.total)}
                  {state.label ? ` · ${state.label}` : ''}
                </span>
                <span>
                  {state.status === 'done'
                    ? 'Upload complete'
                    : interrupted
                      ? 'Interrupted'
                      : state.error || 'Upload error'}
                </span>
              </div>
            </div>
          )}

        <div className="flex flex-wrap items-center justify-end gap-2">
          {resumable && (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={discard}
                className="h-8 text-xs"
              >
                <Trash2 size={14} className="mr-1" />
                Discard
              </Button>
              <Button type="button" onClick={resume} className="h-8 text-xs">
                <RotateCcw size={14} className="mr-1" />
                Resume upload
              </Button>
            </>
          )}
          {uploading && (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                // We no longer have a direct cancel handle here;
                // users can close the tab or use the global toast controls.
              }}
              className="h-8 text-xs"
              disabled
            >
              Uploading...
            </Button>
          )}
          {!resumable && (
            <Button
              type="button"
              onClick={submit}
              disabled={!audioFiles.length || uploading}
              className="h-8 text-xs"
            >
              {uploading ? 'Uploading...' : 'Upload'}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
