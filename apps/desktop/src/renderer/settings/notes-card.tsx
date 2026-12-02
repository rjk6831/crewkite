import type { DesktopSource } from '@crewkite/client';
import {
  normalizeNoteText,
  PROJECT_NOTE_CHARACTERS,
  type ProjectNotesRead,
} from '@crewkite/contracts';
import { useEffect, useRef, useState } from 'react';
import { addNote, editNote, readNotes, removeNote, type ThreadSource } from '../thread/commands.ts';

type Draft = { text: string; editing: string | null };
const EMPTY: Draft = { text: '', editing: null };

/**
 * Notes for one project. The controller sends them with every message to every provider, and it
 * holds the size limits, so this card shows what it answers and the sentence it gives when a limit
 * stops a change.
 */
export function NotesCard({
  source,
  projectId,
  onChanged,
}: {
  source: ThreadSource & Pick<DesktopSource, 'saveNotes'>;
  /** The project picked at the top of the Project scope, or empty when there is none. */
  projectId: string;
  /** Called after a note is added, edited or deleted. */
  onChanged?: () => void;
}) {
  const [read, setRead] = useState<ProjectNotesRead | null>(null);
  // The sentence under the card belongs to a project too. A change that ends after the person
  // picked another project leaves its sentence, failure included, for when they come back.
  const [notes, setNotes] = useState<Record<string, string | null>>({});
  // A failed read speaks until the next read of the project on screen, or until a change on that
  // project says how it went.
  const [unread, setUnread] = useState<string | null>(null);
  const note = unread ?? notes[projectId] ?? null;
  const say = (target: string, text: string | null) => {
    if (target === shown.current) setUnread(null);
    setNotes((all) => ({ ...all, [target]: text }));
  };
  // A draft belongs to the project it was typed for. Another project picked at the top shows its
  // own draft, and coming back shows this one again, so typed text is never lost and never saved
  // into a project it was not written for.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const { text, editing } = drafts[projectId] ?? EMPTY;
  const setDraft = (draft: Draft) => setDrafts((all) => ({ ...all, [projectId]: draft }));
  const setText = (value: string) => setDraft({ text: value, editing });
  useEffect(() => {
    setRead(null);
    setUnread(null);
    if (!projectId) return;
    let live = true;
    readNotes(source, projectId).then(
      (next) => live && setRead(next),
      (failure: unknown) =>
        live && setUnread(failure instanceof Error ? failure.message : 'Notes could not be read.'),
    );
    return () => {
      live = false;
    };
  }, [source, projectId]);

  // The project on screen now. A list that arrives for another project is dropped, so the list
  // always belongs to the project the person is looking at.
  const shown = useRef(projectId);
  shown.current = projectId;
  // Resolves true once the change is saved, whichever project is on screen by then.
  async function change(run: () => Promise<ProjectNotesRead>, done: string) {
    const target = projectId;
    try {
      const next = await run();
      onChanged?.();
      if (shown.current === target) setRead(next);
      say(target, done);
      return true;
    } catch (failure) {
      say(target, failure instanceof Error ? failure.message : 'The change was not saved.');
      return false;
    }
  }
  // Main reads the notes from the controller and writes the Markdown through its save dialog.
  async function exportFile() {
    const target = projectId;
    if (!source.saveNotes) {
      say(target, 'Export needs the desktop app.');
      return;
    }
    try {
      say(target, (await source.saveNotes(target)) === 'saved' ? 'Saved.' : null);
    } catch (failure) {
      say(target, failure instanceof Error ? failure.message : 'The file was not saved.');
    }
  }
  const clean = normalizeNoteText(text);
  const valid = clean !== '' && clean.length <= PROJECT_NOTE_CHARACTERS;
  return (
    <section className="st-card" aria-labelledby="settings-notes">
      <header className="st-card-head">
        <h2 id="settings-notes">Project notes</h2>
        <span className="st-detail">
          {read
            ? `${read.bytes.toLocaleString('en-US')} of ${read.capBytes.toLocaleString('en-US')} bytes used`
            : 'Sent with every message'}
        </span>
      </header>
      {!projectId ? (
        <p className="st-note">Add a project to keep notes for it.</p>
      ) : (
        <div className="st-rows">
          {read?.notes.map((entry) => (
            <div className="st-row" key={entry.id}>
              <div className="st-field">
                <span className="st-name">{new Date(entry.createdAt).toLocaleDateString()}</span>
                <small className="st-hint st-note-text">{entry.text}</small>
              </div>
              <div className="st-controls">
                <button
                  className="button secondary"
                  type="button"
                  onClick={() => setDraft({ text: entry.text, editing: entry.id })}
                >
                  Edit
                </button>
                <button
                  className="button secondary"
                  type="button"
                  onClick={() =>
                    void change(() => removeNote(source, projectId, entry.id), 'Deleted.').then(
                      (done) => {
                        if (done && editing === entry.id) setDraft(EMPTY);
                      },
                    )
                  }
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
          <form
            className="st-row"
            onSubmit={(event) => {
              event.preventDefault();
              if (!valid || !projectId) return;
              void change(
                () =>
                  editing
                    ? editNote(source, projectId, editing, clean)
                    : addNote(source, projectId, clean),
                'Saved.',
              ).then((done) => {
                if (done) setDraft(EMPTY);
              });
            }}
          >
            <div className="st-field">
              <label className="st-name" htmlFor="notes-text">
                {editing ? 'Edit note' : 'New note'}
              </label>
              <textarea
                id="notes-text"
                value={text}
                rows={3}
                maxLength={PROJECT_NOTE_CHARACTERS * 2}
                onChange={(event) => setText(event.target.value)}
              />
              <small className="st-hint">
                {clean.length} of {PROJECT_NOTE_CHARACTERS} characters.
              </small>
            </div>
            <div className="st-controls">
              <button className="button primary" type="submit" disabled={!valid}>
                {editing ? 'Save changes' : 'Add note'}
              </button>
              {editing && (
                <button className="button secondary" type="button" onClick={() => setDraft(EMPTY)}>
                  Cancel
                </button>
              )}
              <button
                className="button secondary"
                type="button"
                disabled={!read || read.notes.length === 0}
                onClick={() => void exportFile()}
              >
                Export Markdown
              </button>
            </div>
          </form>
        </div>
      )}
      {note && (
        <p className="st-note" role="status">
          {note}
        </p>
      )}
    </section>
  );
}
