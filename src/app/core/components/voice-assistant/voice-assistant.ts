import { HttpErrorResponse } from '@angular/common/http';
import { Component, DestroyRef, OnDestroy, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { NavigationEnd, Router } from '@angular/router';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';
import { filter } from 'rxjs';
import { apiErrorMessage } from '../../models/api-error.model';
import { AgentAction } from '../../models/assistant-message.model';
import { AssistantService } from '../../services/assistant.service';
import { AuthService } from '../../services/auth.service';
import { LanguageService } from '../../services/language.service';

type VoiceState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'done';

/** Minimal typing of the Web Speech API (Chrome/Edge expose it as webkitSpeechRecognition). */
interface Recognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

const CONVERSATION_KEY = 'fisiovital.voice.conversationId';
/** Time to start talking after pressing the button. */
export const START_TIMEOUT_MS = 15_000;
/** Pause that ends the turn once something was said. */
export const PAUSE_MS = 3_000;
/** Longest turn: keeps the recording under the backend's 1 MB and the message around its 1000 characters. */
export const MAX_TURN_MS = 60_000;
const MAX_MESSAGE_LENGTH = 1000;
const RECORDER_BITS_PER_SECOND = 32_000;
/** Microphone level that counts as voice. */
const VOICE_RMS = 0.02;
/** A browser session that ends this fast without any text did not really listen. */
const FAILED_SESSION_MS = 1_000;
const BAR_WEIGHTS = [0.55, 0.85, 1, 0.8, 0.5];

/**
 * Floating voice assistant (US17-US20 by voice). Listens, shows what you say as you speak, sends it to the agent
 * with the open screen, opens the screen the agent asks for (physiotherapists, a profile on a given day…) and reads
 * the answer aloud with the browser's voice, which is free and unlimited.
 */
@Component({
  selector: 'app-voice-assistant',
  imports: [MatIconModule, MatTooltipModule, TranslatePipe],
  templateUrl: './voice-assistant.html',
  styleUrl: './voice-assistant.scss',
  host: { '(document:keydown.escape)': 'close()' },
})
export class VoiceAssistant implements OnDestroy {
  private readonly api = inject(AssistantService);
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly translate = inject(TranslateService);
  private readonly language = inject(LanguageService);

  protected readonly state = signal<VoiceState>('idle');
  protected readonly open = computed(() => this.state() !== 'idle');
  protected readonly transcript = signal('');
  protected readonly reply = signal('');
  protected readonly choices = signal<string[]>([]);
  protected readonly error = signal('');
  /** Microphone level 0..1, smoothed: drives the orb and the bars. */
  protected readonly level = signal(0);
  protected readonly bars = computed(() => BAR_WEIGHTS.map((weight) => 0.18 + Math.min(1, this.level() * 1.8) * weight));
  /** The full chat page has its own microphone: the floating button stays out of its way. */
  protected readonly hidden = signal(false);

  private recognition?: Recognition;
  private recorder?: MediaRecorder;
  private chunks: Blob[] = [];
  private stream?: MediaStream;
  private audioContext?: AudioContext;
  private frame = 0;
  private sendOnEnd = false;
  /** Changes on every new turn and on close: late callbacks of an older turn are ignored. */
  private turn = 0;
  /** Text of the browser sessions of this turn that already ended. */
  private heardText = '';
  private pauseTimer?: ReturnType<typeof setTimeout>;
  private maxTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    const update = () => {
      this.hidden.set(/\/assistant(\/|$)/.test(this.router.url.split(/[?#]/)[0]));
      // Without its button nobody could stop the microphone.
      if (this.hidden() && this.state() === 'listening') this.close();
    };
    update();
    this.router.events
      .pipe(
        filter((event): event is NavigationEnd => event instanceof NavigationEnd),
        takeUntilDestroyed(inject(DestroyRef)),
      )
      .subscribe(update);
  }

  ngOnDestroy(): void {
    this.cancelListening();
    this.cancelSpeech();
  }

  // ---------- Main button ----------

  protected toggle(): void {
    switch (this.state()) {
      case 'listening':
        // Still waiting for the microphone permission: there is nothing to send yet.
        if (this.recognition || this.recorder) this.stopListening();
        else this.close();
        break;
      case 'speaking':
        this.cancelSpeech();
        this.state.set('done');
        break;
      case 'thinking':
        break;
      default:
        this.listen();
    }
  }

  protected close(): void {
    if (this.state() === 'idle') return;
    this.cancelListening();
    this.cancelSpeech();
    this.state.set('idle');
  }

  protected choose(choice: string): void {
    this.cancelSpeech();
    this.transcript.set(choice);
    this.ask(choice);
  }

  // ---------- Listening ----------

  private async listen(): Promise<void> {
    this.cancelListening();
    this.cancelSpeech();
    const turn = this.turn;
    this.error.set('');
    this.transcript.set('');
    this.reply.set('');
    this.choices.set([]);
    this.heardText = '';
    this.sendOnEnd = false;
    this.state.set('listening');

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      if (turn === this.turn) this.fail(this.translate.instant('assistant.voicePermissionDenied'));
      return;
    }
    if (turn !== this.turn) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.stream = stream;
    this.startMeter(stream);
    this.waitForPause(START_TIMEOUT_MS);
    this.maxTimer = setTimeout(() => this.stopListening(), MAX_TURN_MS);

    const Ctor = (window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition })
      .SpeechRecognition ?? (window as unknown as { webkitSpeechRecognition?: new () => Recognition }).webkitSpeechRecognition;
    if (Ctor) {
      this.listenWithBrowser(Ctor, stream);
    } else {
      this.listenWithRecorder(stream);
    }
  }

  /**
   * Chrome/Edge: live transcript while you speak. The browser may end its session at any time (a short pause, its own
   * limit…), which is not the end of the turn: it starts again until you press the button or pause for PAUSE_MS.
   */
  private listenWithBrowser(Ctor: new () => Recognition, stream: MediaStream): void {
    const recognition = new Ctor();
    this.recognition = recognition;
    recognition.lang = this.language.current();
    recognition.interimResults = true;
    recognition.continuous = true;
    const startedAt = performance.now();
    let sessionText = '';
    let failed = false;
    recognition.onresult = (event) => {
      // Rebuilt from all the results of the session, so nothing is lost or repeated.
      sessionText = joinText(...Array.from(event.results, (result) => result[0].transcript));
      this.transcript.set(joinText(this.heardText, sessionText));
      if (!this.sendOnEnd && sessionText) this.waitForPause(PAUSE_MS);
    };
    recognition.onerror = (event) => {
      if (event.error === 'not-allowed') {
        this.cancelListening();
        this.fail(this.translate.instant('assistant.voicePermissionDenied'));
      } else if (event.error !== 'no-speech') {
        failed = true;
      }
    };
    recognition.onend = () => {
      this.recognition = undefined;
      this.heardText = joinText(this.heardText, sessionText);
      if (this.sendOnEnd) {
        this.finishTurn(this.heardText);
      } else if (failed || (!sessionText && performance.now() - startedAt < FAILED_SESSION_MS)) {
        // The browser's speech service doesn't work here: keep listening with the recorder.
        this.listenWithRecorder(stream);
      } else {
        this.listenWithBrowser(Ctor, stream);
      }
    };
    try {
      recognition.start();
    } catch {
      this.detachRecognition();
      this.listenWithRecorder(stream);
    }
  }

  /** Other browsers, or when the browser's speech service fails: record and transcribe with the backend (Gemini). */
  private listenWithRecorder(stream: MediaStream): void {
    if (typeof MediaRecorder === 'undefined') {
      this.fail(this.translate.instant('assistant.voiceUnavailable'));
      return;
    }
    const turn = this.turn;
    this.chunks = [];
    const recorder = new MediaRecorder(stream, { audioBitsPerSecond: RECORDER_BITS_PER_SECOND });
    this.recorder = recorder;
    recorder.ondataavailable = (event) => event.data.size > 0 && this.chunks.push(event.data);
    recorder.onstop = () => {
      if (turn !== this.turn) return;
      this.recorder = undefined;
      this.releaseMicrophone();
      const audio = new Blob(this.chunks, { type: recorder.mimeType || 'audio/webm' });
      this.state.set('thinking');
      this.api.transcribe(audio, audio.type.includes('mp4') ? 'voice.mp4' : 'voice.webm').subscribe({
        next: ({ transcript }) => {
          if (turn === this.turn) this.finishTurn(joinText(this.heardText, transcript));
        },
        error: (error: HttpErrorResponse) => {
          if (turn === this.turn) this.fail(apiErrorMessage(error) ?? this.translate.instant('errors.network'));
        },
      });
    };
    recorder.start();
  }

  /** Ends the turn and sends what was said. */
  private stopListening(): void {
    this.clearTimers();
    this.sendOnEnd = true;
    if (this.recognition) this.recognition.stop();
    else if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
  }

  /** Drops the current turn without sending anything; its pending callbacks no longer count. */
  private cancelListening(): void {
    this.turn++;
    this.detachRecognition();
    if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    this.recorder = undefined;
    this.releaseMicrophone();
  }

  private detachRecognition(): void {
    const recognition = this.recognition;
    if (!recognition) return;
    this.recognition = undefined;
    recognition.onresult = recognition.onerror = recognition.onend = null;
    recognition.abort();
  }

  private finishTurn(text: string): void {
    this.releaseMicrophone();
    const message = text.slice(0, MAX_MESSAGE_LENGTH).trim();
    this.transcript.set(message);
    if (message) this.ask(message);
    else this.fail(this.translate.instant('assistant.voiceNotHeard'));
  }

  /** Ends the turn after this time, unless voice is heard before and the wait starts again. */
  private waitForPause(ms: number): void {
    clearTimeout(this.pauseTimer);
    this.pauseTimer = setTimeout(() => this.stopListening(), ms);
  }

  private clearTimers(): void {
    clearTimeout(this.pauseTimer);
    clearTimeout(this.maxTimer);
  }

  /** Mic level for the animation; with the recorder fallback it also detects the voice. */
  private startMeter(stream: MediaStream): void {
    const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Context) return;
    this.audioContext = new Context();
    if (this.audioContext.state === 'suspended') this.audioContext.resume().catch(() => undefined);
    const analyser = this.audioContext.createAnalyser();
    analyser.fftSize = 512;
    this.audioContext.createMediaStreamSource(stream).connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    const tick = () => {
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const value of data) sum += ((value - 128) / 128) ** 2;
      const rms = Math.sqrt(sum / data.length);
      this.level.update((previous) => previous * 0.7 + Math.min(1, rms * 4) * 0.3);
      if (this.recorder?.state === 'recording' && rms > VOICE_RMS) this.waitForPause(PAUSE_MS);
      this.frame = requestAnimationFrame(tick);
    };
    tick();
  }

  private releaseMicrophone(): void {
    this.clearTimers();
    cancelAnimationFrame(this.frame);
    this.audioContext?.close().catch(() => undefined);
    this.audioContext = undefined;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = undefined;
    this.level.set(0);
  }

  // ---------- Agent ----------

  private ask(text: string): void {
    const turn = this.turn;
    this.state.set('thinking');
    this.choices.set([]);
    const conversationId = Number(sessionStorage.getItem(CONVERSATION_KEY)) || null;
    this.api.send(text, conversationId, { screen: this.router.url.slice(0, 200), voice: true }).subscribe({
      next: (answer) => {
        // Closed or talking again: an old answer must not interrupt.
        if (turn !== this.turn) return;
        sessionStorage.setItem(CONVERSATION_KEY, String(answer.conversationId));
        this.reply.set(answer.reply);
        this.choices.set(answer.choices ?? []);
        this.navigate(answer.action ?? null, answer.conversationId);
        this.speak(answer.reply);
      },
      error: (error: HttpErrorResponse) => {
        if (turn === this.turn) this.fail(apiErrorMessage(error) ?? this.translate.instant('errors.network'));
      },
    });
  }

  /** Turns the agent's action into a route of the signed-in user's group. */
  private navigate(action: AgentAction | null, conversationId: number): void {
    const url = routeFor(action, this.auth.basePath(), conversationId);
    if (url) this.router.navigateByUrl(url);
  }

  private speak(text: string): void {
    if (typeof speechSynthesis === 'undefined' || !text) {
      this.state.set('done');
      return;
    }
    speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    const lang = this.language.current();
    utterance.lang = lang;
    const voices = speechSynthesis.getVoices();
    utterance.voice = voices.find((v) => v.lang === lang) ?? voices.find((v) => v.lang.startsWith(lang.slice(0, 2))) ?? null;
    utterance.onend = () => this.state() === 'speaking' && this.state.set('done');
    utterance.onerror = () => this.state() === 'speaking' && this.state.set('done');
    this.state.set('speaking');
    speechSynthesis.speak(utterance);
  }

  private cancelSpeech(): void {
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
  }

  private fail(message: string): void {
    this.releaseMicrophone();
    this.error.set(message);
    this.state.set('done');
  }
}

function joinText(...parts: string[]): string {
  return parts.map((part) => part.trim()).filter(Boolean).join(' ');
}

/** Route of a page for the user's group (/patient or /physiotherapist); null for pages that group doesn't have. */
export function routeFor(action: AgentAction | null, base: string, conversationId?: number): string | null {
  if (!action?.page) return null;
  const patient = base === '/patient';
  switch (action.page) {
    case 'HOME':
      return `${base}/home`;
    case 'NOTIFICATIONS':
      return `${base}/notifications`;
    case 'ASSISTANT':
      return conversationId ? `${base}/assistant/${conversationId}` : `${base}/assistant`;
    case 'PHYSIOTHERAPISTS':
      return patient ? `${base}/physiotherapists${action.specialty ? `?specialty=${encodeURIComponent(action.specialty)}` : ''}` : null;
    case 'PHYSIOTHERAPIST_PROFILE':
      return patient && action.physiotherapistId
        ? `${base}/physiotherapists/${action.physiotherapistId}${action.date ? `?date=${encodeURIComponent(action.date)}` : ''}`
        : null;
    case 'APPOINTMENTS':
      return patient ? `${base}/appointments` : null;
    case 'APPOINTMENT_HISTORY':
      return patient ? `${base}/appointments?view=history` : null;
    case 'TREATMENT_PLANS':
      return patient ? `${base}/treatment-plans` : null;
    case 'AGENDA':
      return patient ? null : `${base}/agenda`;
    case 'AVAILABILITY':
      return patient ? null : `${base}/availability`;
    case 'PATIENTS':
      return patient ? null : `${base}/patients`;
    default:
      return null;
  }
}
