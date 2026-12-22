/** Browser-safe NAS archive protocol. Credentials and filesystem paths stay server-side. */
export type VoiceRecordingState =
  | 'saved'
  | 'not_speech'
  | 'uploading'
  | 'upload_failed'
  | 'capturing'
  | 'queued'
  | 'pending'
  | 'submitting'
  | 'submitted'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'submission_unknown'
  | 'result_unknown'
  | 'waiting_configuration'
  | 'paused'
  | 'recorded';

export interface VoiceRecording {
  id: string;
  cameraId: string;
  cameraName: string;
  startedAt: string;
  endedAt: string | null;
  durationSeconds: number;
  state: VoiceRecordingState;
  taskId: string | null;
  error: string | null;
  createdAt: string;
  utteranceCount: number;
  captureSessionId?: string;
  sampleOffset?: number;
  sampleRate?: number;
}

/** Same-origin media URL; the short-lived capability is held in an HttpOnly cookie. */
export interface VoicePlaybackSession {
  url: string;
  expiresAt: string;
}

export interface VoiceReviewRequest {
  id: string;
  scope: 'entry';
  requestedBy: string;
  createdAt: string;
  status: 'pending' | 'approved' | 'rejected' | 'revoked';
  myDecision: boolean | null;
  canApprove: boolean;
  decisions: Array<{ userId: string; name: string; approved: boolean | null }>;
}

export interface VoiceReviewRequests {
  items: VoiceReviewRequest[];
}

/** Timeline evidence contains positions only; original words require consent. */
export type VoiceDailySummaryView = Omit<VoiceDailySummary, 'sources'> & {
  sources: Array<Pick<VoiceSummarySource, 'id' | 'recordingId' | 'absoluteStartAt'>>;
};

export interface VoiceUtterance {
  id: string;
  recordingId: string;
  startSeconds: number;
  endSeconds: number;
  text: string;
  originalText: string;
  person: string;
  version: number;
  speakerLocalId?: string | null;
  personId?: string | null;
  identitySource?: 'manual' | 'voiceprint' | 'unknown';
  matchScore?: number | null;
  /** Derived review text; the stored ASR/current human text above remains intact. */
  displayText?: string;
  textSource?: 'asr' | 'manual' | 'review';
  review?: VoiceReviewFlags;
}

export interface VoiceReviewFlags {
  uncertain: boolean;
  /** Auxiliary inference, never proof that a voice comes from a media device. */
  mediaLikely: boolean | null;
}

export interface VoiceReviewSource {
  id: string;
  utteranceId: string;
  recordingId: string;
  version: number;
  text: string;
  originalText: string;
  textManual: boolean;
  person: string;
  personId: string | null;
  /** ASR diarization label, meaningful only within this recordingId. */
  speakerLocalId: string | null;
  identitySource: 'manual' | 'voiceprint' | 'unknown';
  matchScore: number | null;
  absoluteStartAt: string;
  startSeconds: number;
  endSeconds: number;
  rmsDbfs: number | null;
  speechRatio: number | null;
  acousticScope: 'recording';
  rmsKind: 'max_speech_segment_rms_dbfs';
  matchScoreKind: 'cosine_similarity';
}

export interface VoiceReviewJob {
  id: string;
  inputFingerprint: string;
  date: string;
  sources: VoiceReviewSource[];
}

export interface VoiceConversationReview {
  utterances: Array<VoiceReviewFlags & { sourceId: string; correctedText: string }>;
  topics: Array<{ text: string; sourceIds: string[] }>;
}

export interface VoiceRecordingList {
  items: VoiceRecording[];
  total: number;
}
export interface VoiceRecordingDetail {
  recording: VoiceRecording;
  utterances: VoiceUtterance[];
  reviewTopics?: VoiceConversationReview['topics'];
}
export interface VoiceCamera {
  id: string;
  name: string;
  desiredState: 'paused' | 'recording';
  state: string;
  lastAudioAt: string | null;
  error: string | null;
}
export interface VoiceEnabledStatus {
  enabled: true;
  capabilities: { capture: boolean; asr: boolean; speakerMatching: boolean };
  cameras: VoiceCamera[];
  usage: { date: string; submittedSeconds: number; actualSeconds?: number };
  queue: Record<string, number>;
  speakerMatchingStatus: 'ready' | 'unavailable';
}
export interface VoiceDisabledStatus {
  enabled: false;
  reason: 'not_available';
  message: string;
}
export type VoiceStatus = VoiceEnabledStatus | VoiceDisabledStatus;
export interface VoiceControlResult {
  commandId: string;
  cameraId: string;
  desiredState: 'paused' | 'recording';
  acknowledged: boolean;
}
export interface VoiceUtterancePatch {
  expectedVersion: number;
  text?: string;
  person?: string;
  personId?: string | null;
}
export interface VoiceSpeaker {
  id: string;
  name: string;
  color: string;
  version: number;
  sampleCount: number;
  createdAt: string;
  updatedAt: string;
}
export interface VoiceSpeakerSample {
  recordingId: string;
  startSeconds: number;
  endSeconds: number;
}
export interface VoiceSpeakerReference extends VoiceSpeakerSample {
  id: string;
  cameraName: string;
  recordedAt: string;
  createdAt: string;
}
export interface VoiceSpeakerReferences {
  speaker: VoiceSpeaker;
  items: VoiceSpeakerReference[];
}
export interface VoiceSpeakerEnrollment {
  name: string;
  samples: VoiceSpeakerSample[];
  confirmedSingleSpeaker: true;
}
export interface VoiceSpeakerSamplesAppend {
  expectedVersion: number;
  samples: VoiceSpeakerSample[];
  confirmedSingleSpeaker: true;
}
export interface VoiceSpeakerColorPatch {
  expectedVersion: number;
  color: string;
}
export interface VoiceSpeakers {
  available: boolean;
  items: VoiceSpeaker[];
  message?: string;
}
export interface VoiceRecordingFilters {
  date_from?: string;
  date_to?: string;
  camera_id?: string;
  person?: string;
  q?: string;
  has_text?: boolean;
  limit?: number;
  offset?: number;
}

export type VoiceDailySummaryState =
  | 'disabled'
  | 'empty'
  | 'queued'
  | 'running'
  | 'ready'
  | 'stale'
  | 'failed';

export interface VoiceSummarySource {
  id: string;
  recordingId: string;
  utteranceId: string;
  version: number;
  cameraId: string;
  cameraName: string;
  absoluteStartAt: string;
  startSeconds: number;
  endSeconds: number;
  text: string;
  /** Current label, accompanied by evidence so automatic matches are not treated as manual confirmation. */
  person: string;
  identitySource?: VoiceUtterance['identitySource'];
  matchScore?: number | null;
  textSource?: 'asr' | 'manual' | 'review';
  review?: VoiceReviewFlags;
}
export interface VoiceSummaryItem {
  kind: 'topic' | 'decision' | 'todo' | 'uncertain';
  text: string;
  sourceIds: string[];
  /** Derived from cited recordings, never accepted from model-generated times. */
  startAt?: string;
  endAt?: string;
}
export interface VoiceSummaryCoverage {
  recordings: number;
  completedRecordings: number;
  pendingRecordings: number;
  utterances: number;
}
export interface VoiceDailySummary {
  date: string;
  timezone: 'Asia/Shanghai';
  cameraId: string | null;
  status: VoiceDailySummaryState;
  version: number;
  inputFingerprint: string | null;
  generatedAt: string | null;
  updatedAt: string | null;
  provider: 'codex' | null;
  summary: { overview: string; items: VoiceSummaryItem[] } | null;
  sources: VoiceSummarySource[];
  coverage: VoiceSummaryCoverage;
  message: string;
  /** Public fixed diagnostic, never raw model/provider output. */
  error: string | null;
}

export interface VoiceTopicSearchResult {
  status: 'ready' | 'empty';
  answer: string;
  items: Array<{
    date: string;
    startAt: string;
    cameraName: string;
    summary: string;
    recordingId: string;
    startSeconds: number;
    utteranceId: string;
    /** A search item summarizes one continuous conversation about the query. */
    endAt?: string;
    sourceIds?: string[];
    recordingIds?: string[];
    recordings?: VoiceRecording[];
  }>;
  coverage: {
    searchedRecordings: number;
    matchedUtterances: number;
    truncated?: boolean;
  };
}

export interface VoiceActivity {
  items: Array<{ date: string; count: number }>;
}
