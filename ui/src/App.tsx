import { Component, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ErrorInfo, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { Workspace } from './workspace/Workspace'
import { AnalysisNotice } from './workspace/AnalysisNotice'
import { Library, type LibraryTab } from './library/Library'
import { JobPanel } from './library/JobPanel'
import { Credits } from './Credits'
import { host, type Entry, type Opened } from './library/bridge'
import { fromHost } from './library/adapt'
import { preparePlayableSong } from './workspace/playability'
import { useQueue } from './library/useQueue'
import { activeAnalysis, analysisProgress, decodingErrorHeadline, jobTitle } from './library/format'
import { lessonById, lessonNote, lessonSong } from './course/curriculum'
import { FrettedLessonPanel, LessonPanel, PianoLessonPanel } from './course/Course'
import { browseTo, DEFAULT_BROWSE, type CourseBrowse } from './course/browse'
import { pianoLessonById, pianoLessonNote, pianoLessonSong } from './course/piano'
import { frettedLessonById, frettedLessonNote, frettedLessonSong } from './course/fretted'
import { lessonPosition, saveLessonPosition } from './course/state'
import { ReleaseUpdateNotice } from './release/ReleaseUpdateNotice'
import {
  ReleaseUpdateController,
  summarizeReleaseNotes,
} from './release/updates'

type View = { kind: 'library' } | { kind: 'job'; id: string; opened?: Opened } | { kind: 'song'; opened: Opened } | { kind: 'credits' } | { kind: 'lesson'; id: string }
type LessonGuides = { noteNames?: boolean; fingering?: boolean }

const UPDATE_LAST_CHECK_KEY = 'mizan:release-update:last-attempt'
const UPDATE_DISMISSED_VERSION_KEY = 'mizan:release-update:dismissed-version'

function getUpdatePreference(key: string): string | null {
  try { return window.localStorage?.getItem(key) ?? null } catch { return null }
}

function setUpdatePreference(key: string, value: string): void {
  try { window.localStorage?.setItem(key, value) } catch { /* Update preferences are optional. */ }
}

const NOTE: Record<Entry['source'], string> = { youtube: 'Draft transcription', midi: 'Imported MIDI', musicxml: 'Imported MusicXML' }

class WorkspaceBoundary extends Component<{ children: ReactNode; onBack: () => void }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Workspace render failed', error, info)
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="lib lib-empty">
        <main className="lib-main">
          <section className="intake">
            <h1>This song could not be displayed</h1>
            <p role="alert">{this.state.error.message || 'The workspace could not render this song.'}</p>
            <button className="btn btn-primary" onClick={this.props.onBack}>
              Back to library
            </button>
          </section>
        </main>
      </div>
    )
  }
}

export default function App() {
  const [view, setView] = useState<View>({ kind: 'library' })
  const [releaseUpdateController] = useState(() => new ReleaseUpdateController({
    check: () => host.checkReleaseUpdates(),
    readLastAttempt: () => getUpdatePreference(UPDATE_LAST_CHECK_KEY),
    readDismissedVersion: () => getUpdatePreference(UPDATE_DISMISSED_VERSION_KEY),
    writeLastAttempt: (timestamp) => setUpdatePreference(UPDATE_LAST_CHECK_KEY, timestamp),
    writeDismissedVersion: (version) => setUpdatePreference(UPDATE_DISMISSED_VERSION_KEY, version),
  }))
  const releaseUpdate = useSyncExternalStore(
    releaseUpdateController.subscribe,
    releaseUpdateController.getSnapshot,
    releaseUpdateController.getSnapshot,
  )
  const checkReleaseUpdates = useCallback((manual = false) => {
    void releaseUpdateController.check(manual)
  }, [releaseUpdateController])
  const dismissReleaseUpdate = useCallback(() => releaseUpdateController.dismiss(), [releaseUpdateController])
  useEffect(() => { void releaseUpdateController.start() }, [releaseUpdateController])
  // The selected library tab is kept while a song or lesson is open so Back returns to it.
  const [libraryTab, setLibraryTab] = useState<LibraryTab>('catalog')
  // Where the Course tab is (instrument, drum list, genre); Back shows the list a lesson came from. Not stored.
  const [courseBrowse, setCourseBrowse] = useState<CourseBrowse>(DEFAULT_BROWSE)
  // Note letters and Fingering follow this run of lessons; Back clears them. The practice views use saved preferences.
  const [lessonGuides, setLessonGuides] = useState<LessonGuides>({})
  const keepGuides = useCallback(({ noteNames, fingering }: { noteNames: boolean; fingering: boolean }) =>
    setLessonGuides((current) => current.noteNames === noteNames && current.fingering === fingering ? current : { ...current, noteNames, fingering }), [])
  const openLesson = useCallback((id: string) => {
    setCourseBrowse((current) => browseTo(id, current))
    setView({ kind: 'lesson', id })
  }, [])
  const [openError, setOpenError] = useState<string | null>(null)
  const [openRevision, setOpenRevision] = useState(0)
  const [reprocessing, setReprocessing] = useState(false)
  const [analysisError, setAnalysisError] = useState<string | null>(null)
  const [playabilityError, setPlayabilityError] = useState<string | null>(null)
  const queue = useQueue()
  const clearFinished = queue.clearFinished

  const prepareOpened = useCallback(async (id: string, opened: Opened): Promise<Opened> => {
    const prepared = preparePlayableSong(fromHost(opened.song))
    if (prepared.request) {
      try {
        await host.savePlayability(id, prepared.request)
        setPlayabilityError(null)
      } catch (error) {
        setPlayabilityError(error instanceof Error
          ? `The playable version was prepared but could not be saved: ${error.message}`
          : 'The playable version was prepared but could not be saved.')
      }
    }
    return { ...opened, song: prepared.song }
  }, [])
  const pendingOpen = useRef(new Map<string, Promise<Opened>>())
  const openPrepared = useCallback((id: string) => {
    const existing = pendingOpen.current.get(id)
    if (existing) return existing
    const pending = host.open(id).then((opened) => prepareOpened(id, opened))
    pendingOpen.current.set(id, pending)
    void pending.finally(() => {
      if (pendingOpen.current.get(id) === pending) pendingOpen.current.delete(id)
    }).catch(() => {})
    return pending
  }, [prepareOpened])

  const open = useCallback(async (id: string) => {
    setOpenError(null)
    setPlayabilityError(null)
    try {
      const opened = await openPrepared(id)
      clearFinished()
      setAnalysisError(null)
      setOpenRevision((revision) => revision + 1)
      setView({ kind: 'song', opened })
    } catch (e) {
      setOpenError(e instanceof Error ? e.message : 'That song could not be opened.')
      setView({ kind: 'library' })
    }
  }, [clearFinished, openPrepared])

  const completedJob = queue.finished?.kind === 'transcribe' && queue.finished.status === 'done'
    ? queue.finished : null
  const preparedCompletion = useRef<string | null>(null)
  useEffect(() => {
    if (!completedJob?.songId || preparedCompletion.current === completedJob.id) return
    preparedCompletion.current = completedJob.id
    void openPrepared(completedJob.songId).catch((error) => {
      setPlayabilityError(error instanceof Error
        ? `The completed transcription could not be optimized: ${error.message}`
        : 'The completed transcription could not be optimized.')
    })
  }, [completedJob, openPrepared])

  const back = useCallback(() => {
    setView({ kind: 'library' })
    setLessonGuides({})
    queue.bump()
  }, [queue])

  const closePanel = useCallback(() => setView((v) => (v.kind === 'job' ? v.opened ? { kind: 'song', opened: v.opened } : { kind: 'library' } : v)), [])

  const job = view.kind === 'job' ? queue.jobs.find((j) => j.id === view.id) : undefined
  const done = queue.finished
  const opened = view.kind === 'song' || view.kind === 'job' ? view.opened : undefined
  const lesson = view.kind === 'lesson' ? lessonById(view.id) : undefined
  const pianoLesson = view.kind === 'lesson' && !lesson ? pianoLessonById(view.id) : undefined
  const frettedLesson = view.kind === 'lesson' && !lesson && !pianoLesson ? frettedLessonById(view.id) : undefined
  // One song and starting setup per opened lesson, so the workspace keeps its engine across renders. A lesson always
  // starts at bar 1; its loop and other saved choices carry over.
  const practised = useMemo(() => lesson ? { song: lessonSong(lesson), start: { ...lessonPosition(lesson), bar: 1 } }
    : pianoLesson ? { song: pianoLessonSong(pianoLesson), start: { ...lessonPosition(pianoLesson), bar: 1 } }
      : frettedLesson && { song: frettedLessonSong(frettedLesson), start: { ...lessonPosition(frettedLesson), bar: 1 } }, [lesson, pianoLesson, frettedLesson])
  const updating = opened && activeAnalysis(queue.jobs, opened.entry.id)
  const updated = opened && done?.songId === opened.entry.id
  const decodingHeadline = decodingErrorHeadline(opened?.song.decodingErrors?.count)
  const hasAnalysisStatus = opened?.entry.source === 'youtube' &&
    (opened.entry.outdated || updating || updated)
  const reprocess = async () => {
    if (!opened || reprocessing) return
    setReprocessing(true)
    setAnalysisError(null)
    try {
      const job = await host.reprocess(opened.entry.id, opened.entry.splitOnly)
      await queue.refresh()
      setView((current) => (current.kind === 'song' || current.kind === 'job') && current.opened === opened
        ? { kind: 'job', id: job.id, opened } : current)
    } catch (error) {
      setAnalysisError(error instanceof Error ? error.message : 'Analysis could not be queued.')
    } finally {
      setReprocessing(false)
    }
  }

  return (
    <>
      {view.kind === 'credits' ? (
        <Credits onBack={() => setView({ kind: 'library' })} />
      ) : lesson && practised ? (
        <WorkspaceBoundary key={`course:${lesson.id}`} onBack={back}>
          <Workspace
            key={`course:${lesson.id}`}
            song={practised.song}
            songId={`course:${lesson.id}`}
            start={practised.start}
            note={lessonNote(lesson)}
            defaults={{ click: true, drums: 'kit', noteNames: lessonGuides.noteNames, fingering: lessonGuides.fingering }}
            onGuides={keepGuides}
            onPosition={(position) => saveLessonPosition(lesson, position)}
            onBack={back}
            analysisNotice={<LessonPanel lesson={lesson} onLesson={openLesson} />}
          />
        </WorkspaceBoundary>
      ) : pianoLesson && practised ? (
        <WorkspaceBoundary key={`course:${pianoLesson.id}`} onBack={back}>
          <Workspace
            key={`course:${pianoLesson.id}`}
            song={practised.song}
            songId={`course:${pianoLesson.id}`}
            start={practised.start}
            note={pianoLessonNote(pianoLesson)}
            defaults={{ click: true, piano: 'hands', noteNames: lessonGuides.noteNames, fingering: lessonGuides.fingering }}
            onGuides={keepGuides}
            onPosition={(position) => saveLessonPosition(pianoLesson, position)}
            onBack={back}
            analysisNotice={<PianoLessonPanel lesson={pianoLesson} onLesson={openLesson} />}
          />
        </WorkspaceBoundary>
      ) : frettedLesson && practised ? (
        <WorkspaceBoundary key={`course:${frettedLesson.id}`} onBack={back}>
          <Workspace
            key={`course:${frettedLesson.id}`}
            song={practised.song}
            songId={`course:${frettedLesson.id}`}
            start={practised.start}
            note={frettedLessonNote(frettedLesson)}
            defaults={{ click: true, guitar: 'fretboard', bass: 'fretboard', noteNames: lessonGuides.noteNames, fingering: lessonGuides.fingering }}
            onGuides={keepGuides}
            onPosition={(position) => saveLessonPosition(frettedLesson, position)}
            onBack={back}
            analysisNotice={<FrettedLessonPanel lesson={frettedLesson} onLesson={openLesson} />}
          />
        </WorkspaceBoundary>
      ) : opened ? (
        <WorkspaceBoundary key={`${opened.entry.id}:${openRevision}`} onBack={back}>
          <Workspace
          key={`${opened.entry.id}:${openRevision}`}
          song={opened.song}
          songId={opened.entry.id}
          stems={opened.stems}
          // Opening a song starts it from the top; its saved loop, speed and mixer come with it.
          start={opened.entry.position && { ...opened.entry.position, bar: 1 }}
          note={opened.entry.splitOnly ? 'Separated audio · no transcription' : `${NOTE[opened.entry.source]}${opened.entry.recording ? '' : ' · synth playback'}`}
          onPosition={(p) => void host.savePosition(opened.entry.id, p)}
          onDeleteTrack={async (trackId) => {
            const updated = await host.deleteScoreTrack(opened.entry.id, trackId)
            const prepared = await prepareOpened(opened.entry.id, updated)
            setOpenRevision((revision) => revision + 1)
            setView({ kind: 'song', opened: prepared })
          }}
          onSaveInstrument={async (trackId, gmProgram) => {
            const songId = opened.entry.id
            const updated = await host.changeScoreTrackInstrument(songId, trackId, gmProgram)
            const refreshed = await prepareOpened(songId, updated)
            setView((current) => current.kind === 'song' && current.opened.entry.id === songId
              ? { kind: 'song', opened: refreshed } : current)
          }}
          onBack={back}
          analysisNotice={decodingHeadline || hasAnalysisStatus ? (
            <AnalysisNotice
              decodingHeadline={decodingHeadline}
              status={hasAnalysisStatus ? {
                headline: updating ? analysisProgress(updating) : updated ? 'Updated analysis is ready' : 'Older analysis',
                detail: `You are viewing the saved result. ${updating ? 'Keep practicing while it updates; new tracks appear when you open the finished result.' :
                  updated ? 'Open the updated result to see its tracks.' : 'Redo analysis with the selected model. Saved audio tracks are reused when possible; this result stays available.'}`,
                action: updating ? <button className="btn" onClick={() => setView({ kind: 'job', id: updating.id, opened })}>View progress</button> :
                  updated ? <button className="btn" onClick={() => { queue.clearFinished(); void open(opened.entry.id) }}>Open updated analysis</button> :
                    <button className="btn" disabled={reprocessing} onClick={() => void reprocess()}>{reprocessing ? 'Queuing...' : 'Redo analysis'}</button>,
              } : null}
              error={analysisError}
            />
          ) : undefined}
          />
        </WorkspaceBoundary>
      ) : (
        <Library
          jobs={queue.jobs}
          version={queue.version}
          selectedJob={job?.id}
          onQueueChange={queue.refresh}
          onOpen={(e) => void open(e.id)}
          onCredits={() => setView({ kind: 'credits' })}
          onLesson={openLesson}
          courseBrowse={courseBrowse}
          onCourseBrowse={setCourseBrowse}
          tab={libraryTab}
          onTab={setLibraryTab}
          releaseUpdate={releaseUpdate}
          onCheckReleaseUpdates={() => checkReleaseUpdates(true)}
          onDetails={(j) => setView((v) => (v.kind === 'job' && v.id === j.id ? { kind: 'library' } : { kind: 'job', id: j.id }))}
        />
      )}
      {job && <JobPanel job={job} jobs={queue.jobs} onClose={closePanel} onChange={queue.refresh} onOpen={(id) => void open(id)} />}
      {openError && (
        <div className="notice" role="alert">
          <p>{openError}</p>
          <button className="icon-btn" aria-label="Dismiss" onClick={() => setOpenError(null)}>
            <X size={16} />
          </button>
        </div>
      )}
      {playabilityError && (
        <div className="notice" role="alert">
          <p>{playabilityError}</p>
          <button className="icon-btn" aria-label="Dismiss" onClick={() => setPlayabilityError(null)}>
            <X size={16} />
          </button>
        </div>
      )}
      {done && view.kind === 'song' && !updated && (
        <div className="notice" role="status">
          <p>
            <strong>{jobTitle(done)}</strong> is ready
          </p>
          {done.songId && (
            <button className="btn btn-quiet" onClick={() => (queue.clearFinished(), void open(done.songId!))}>
              Open
            </button>
          )}
          <button className="icon-btn" aria-label="Dismiss" onClick={queue.clearFinished}>
            <X size={16} />
          </button>
        </div>
      )}
      {releaseUpdate.showNotification && releaseUpdate.result?.status === 'update-available'
        && releaseUpdate.result.latestVersion && releaseUpdate.result.releaseUrl && (
          <ReleaseUpdateNotice
            version={releaseUpdate.result.tagName ?? `v${releaseUpdate.result.latestVersion}`}
            summary={summarizeReleaseNotes(releaseUpdate.result.releaseNotes)}
            releaseUrl={releaseUpdate.result.releaseUrl}
            onDismiss={dismissReleaseUpdate}
          />
        )}
    </>
  )
}
