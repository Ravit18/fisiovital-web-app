import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { provideTranslateService } from '@ngx-translate/core';
import { environment } from '../../../../environments/environment';
import {
  MAX_TURN_MS,
  PAUSE_MS,
  SPEECH_TIMEOUT_MS,
  START_TIMEOUT_MS,
  STOP_TIMEOUT_MS,
  VoiceAssistant,
  browserVoice,
  routeFor,
} from './voice-assistant';

const messagesUrl = `${environment.apiBaseUrl}/assistant/messages`;
const speechUrl = `${environment.apiBaseUrl}/assistant/speech`;

class FakeAudio {
  static last?: FakeAudio;
  src = '';
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();
  constructor() {
    FakeAudio.last = this;
  }
}

class FakeRecognition {
  static last?: FakeRecognition;
  static created = 0;
  lang = '';
  interimResults = false;
  continuous = false;
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onend: (() => void) | null = null;
  constructor() {
    FakeRecognition.last = this;
    FakeRecognition.created++;
  }
  start(): void {}
  stop(): void {
    this.onend?.();
  }
  abort(): void {}
  say(text: string): void {
    const result = Object.assign([{ transcript: text }], { isFinal: true });
    this.onresult?.({ resultIndex: 0, results: [result] });
  }
}

describe('VoiceAssistant', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.setItem(
      'fisiovital.session',
      JSON.stringify({ token: 't', userId: 1, fullName: 'Carlos Demo', email: 'c@correo.com', role: 'PATIENT' }),
    );
    TestBed.configureTestingModule({
      imports: [VoiceAssistant],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideTranslateService(), provideRouter([])],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('maps the agent actions to routes of each group', () => {
    expect(routeFor({ page: 'PHYSIOTHERAPISTS' }, '/patient')).toBe('/patient/physiotherapists');
    expect(routeFor({ page: 'PHYSIOTHERAPISTS', specialty: 'DEPORTIVA' }, '/patient')).toBe(
      '/patient/physiotherapists?specialty=DEPORTIVA',
    );
    expect(routeFor({ page: 'PHYSIOTHERAPIST_PROFILE', physiotherapistId: 7, date: '2026-12-03' }, '/patient')).toBe(
      '/patient/physiotherapists/7?date=2026-12-03',
    );
    expect(routeFor({ page: 'APPOINTMENT_HISTORY' }, '/patient')).toBe('/patient/appointments?view=history');
    expect(routeFor({ page: 'AGENDA' }, '/physiotherapist')).toBe('/physiotherapist/agenda');
    expect(routeFor({ page: 'AGENDA', date: '2026-12-03' }, '/physiotherapist')).toBe(
      '/physiotherapist/agenda?date=2026-12-03',
    );
    expect(routeFor({ page: 'PATIENTS' }, '/physiotherapist')).toBe('/physiotherapist/patients');
    expect(routeFor({ page: 'PATIENTS', patientName: 'Sofía Huamán' }, '/physiotherapist')).toBe(
      '/physiotherapist/patients?patient=Sof%C3%ADa%20Huam%C3%A1n',
    );
    expect(routeFor({ page: 'AGENDA' }, '/patient')).toBeNull();
    expect(routeFor({ page: 'PHYSIOTHERAPIST_PROFILE' }, '/patient')).toBeNull();
    expect(routeFor(null, '/patient')).toBeNull();
  });

  it('listens, sends what you said with the open screen and opens the page the agent asks for', async () => {
    const stopTrack = vi.fn();
    const originalMedia = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] }) },
    });
    Object.defineProperty(window, 'webkitSpeechRecognition', { configurable: true, value: FakeRecognition });
    Object.defineProperty(globalThis, 'speechSynthesis', {
      configurable: true,
      value: { speak: vi.fn(), cancel: vi.fn(), getVoices: () => [] },
    });
    Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', {
      configurable: true,
      value: class {
        constructor(public text: string) {}
      },
    });

    try {
      const fixture = TestBed.createComponent(VoiceAssistant);
      fixture.detectChanges();
      const router = TestBed.inject(Router);
      const navigate = vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);
      const root = fixture.nativeElement as HTMLElement;

      root.querySelector<HTMLButtonElement>('.voice-fab')!.click();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(root.querySelector('.voice-panel--listening')).not.toBeNull();

      FakeRecognition.last!.say('quiero ver los cupos de Jorge el jueves');
      fixture.detectChanges();
      root.querySelector<HTMLButtonElement>('.voice-action')!.click();
      const request = http.expectOne(messagesUrl);
      expect(request.request.body).toEqual({
        conversationId: null,
        message: 'quiero ver los cupos de Jorge el jueves',
        screen: '/',
        voice: true,
      });
      request.flush({
        conversationId: 9,
        reply: 'Te dejé en pantalla los horarios del jueves de Jorge.',
        source: 'AI',
        choices: [],
        action: { page: 'PHYSIOTHERAPIST_PROFILE', physiotherapistId: 7, date: '2026-12-03' },
      });
      fixture.detectChanges();

      expect(navigate).toHaveBeenCalledWith('/patient/physiotherapists/7?date=2026-12-03');
      expect(root.querySelector('.voice-panel__reply')?.textContent).toContain('horarios del jueves');
      expect(sessionStorage.getItem('fisiovital.voice.conversationId')).toBe('9');
      expect(stopTrack).toHaveBeenCalled();
      http.expectOne(speechUrl);
      fixture.destroy();
    } finally {
      if (originalMedia) Object.defineProperty(navigator, 'mediaDevices', originalMedia);
      Reflect.deleteProperty(window, 'webkitSpeechRecognition');
    }
  });

  describe('turn length', () => {
    const originalMedia = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    let stopTrack: ReturnType<typeof vi.fn>;
    let root: HTMLElement;
    let refresh: () => void;
    const answer = { conversationId: 9, reply: 'Hola', source: 'AI', choices: ['Sí'], action: null };
    const pressMini = () => {
      refresh();
      root.querySelector<HTMLButtonElement>('.voice-action')!.click();
    };
    const press = () => root.querySelector<HTMLButtonElement>('.voice-fab')!.click();
    const isListening = () => {
      refresh();
      return root.querySelector('.voice-panel--listening') !== null;
    };
    const start = async () => {
      press();
      await vi.advanceTimersByTimeAsync(0);
    };

    beforeEach(() => {
      vi.useFakeTimers();
      FakeRecognition.created = 0;
      stopTrack = vi.fn();
      vi.stubGlobal('Audio', FakeAudio);
      vi.stubGlobal(
        'SpeechSynthesisUtterance',
        class {
          constructor(public text: string) {}
        },
      );
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:voice');
      vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: vi.fn().mockImplementation(async () => ({ getTracks: () => [{ stop: stopTrack }] })) },
      });
      Object.defineProperty(window, 'webkitSpeechRecognition', { configurable: true, value: FakeRecognition });
      Object.defineProperty(globalThis, 'speechSynthesis', {
        configurable: true,
        value: { speak: vi.fn(), cancel: vi.fn(), getVoices: () => [] },
      });
      const fixture = TestBed.createComponent(VoiceAssistant);
      refresh = () => fixture.detectChanges();
      refresh();
      root = fixture.nativeElement as HTMLElement;
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      if (originalMedia) Object.defineProperty(navigator, 'mediaDevices', originalMedia);
      else Reflect.deleteProperty(navigator, 'mediaDevices');
      Reflect.deleteProperty(window, 'webkitSpeechRecognition');
    });

    it('keeps listening and keeps the text when the browser ends its session', async () => {
      await start();
      FakeRecognition.last!.say('quiero ver');
      await vi.advanceTimersByTimeAsync(PAUSE_MS - 500);
      FakeRecognition.last!.onend?.();
      expect(isListening()).toBe(true);
      expect(FakeRecognition.created).toBe(2);
      http.expectNone(messagesUrl);

      FakeRecognition.last!.say('los cupos de Jorge');
      await vi.advanceTimersByTimeAsync(PAUSE_MS - 1);
      http.expectNone(messagesUrl);
      await vi.advanceTimersByTimeAsync(1);
      expect(http.expectOne(messagesUrl).request.body.message).toBe('quiero ver los cupos de Jorge');
      expect(stopTrack).toHaveBeenCalled();
    });

    it('gives time to start talking before saying nothing was heard', async () => {
      await start();
      await vi.advanceTimersByTimeAsync(8_000);
      FakeRecognition.last!.onerror?.({ error: 'no-speech' });
      FakeRecognition.last!.onend?.();
      await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS - 8_001);
      expect(isListening()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(isListening()).toBe(false);
      expect(root.querySelector('.voice-panel__error')).not.toBeNull();
    });

    it('ends a turn without pauses at the maximum length', async () => {
      await start();
      for (let elapsed = 0; elapsed < MAX_TURN_MS; elapsed += 1_000) {
        http.expectNone(messagesUrl);
        FakeRecognition.last!.say('sigo hablando');
        await vi.advanceTimersByTimeAsync(1_000);
      }
      http.expectOne(messagesUrl);
    });

    it('is not cut by the previous session when closed and opened again', async () => {
      await start();
      const previous = FakeRecognition.last!;
      refresh();
      root.querySelector<HTMLButtonElement>('.voice-panel__close')!.click();
      expect(previous.onend).toBeNull();
      await start();
      expect(FakeRecognition.last).not.toBe(previous);
      expect(isListening()).toBe(true);
    });

    it('ignores a late answer while you are talking again', async () => {
      await start();
      FakeRecognition.last!.say('hola');
      pressMini();
      const request = http.expectOne(messagesUrl);
      refresh();
      root.querySelector<HTMLButtonElement>('.voice-panel__close')!.click();
      await start();
      request.flush(answer);
      expect(isListening()).toBe(true);
      expect(speechSynthesis.speak).not.toHaveBeenCalled();
    });

    it('cancels when pressed again before the microphone is ready', async () => {
      press();
      press();
      await vi.advanceTimersByTimeAsync(0);
      expect(isListening()).toBe(false);
      expect(FakeRecognition.created).toBe(0);
      expect(stopTrack).toHaveBeenCalled();
    });

    it('speaks with the voice of the chat and listens again after each answer', async () => {
      await start();
      for (let round = 1; round <= 3; round++) {
        FakeRecognition.last!.say(`pregunta ${round}`);
        pressMini();
        const request = http.expectOne(messagesUrl);
        expect(request.request.body.conversationId).toBe(round === 1 ? null : 9);
        request.flush(answer);
        http.expectOne(speechUrl).flush(new Blob(['wav']));
        expect(FakeAudio.last!.src).toBe('blob:voice');
        expect(isListening()).toBe(false);

        FakeAudio.last!.onended!();
        await vi.advanceTimersByTimeAsync(0);
        expect(isListening()).toBe(true);
        expect(FakeRecognition.created).toBe(round + 1);
        expect(root.querySelector('.voice-panel__reply')?.textContent).toContain('Hola');
      }
      expect(speechSynthesis.speak).not.toHaveBeenCalled();
    });

    it.each(['quota', 'slow', 'blocked'])('uses the browser voice and keeps talking when Gemini fails (%s)', async (failure) => {
      await start();
      FakeRecognition.last!.say('hola');
      pressMini();
      http.expectOne(messagesUrl).flush(answer);
      const speech = http.expectOne(speechUrl);
      if (failure === 'quota') speech.flush(new Blob(['{}']), { status: 503, statusText: 'Unavailable' });
      if (failure === 'slow') await vi.advanceTimersByTimeAsync(SPEECH_TIMEOUT_MS);
      if (failure === 'blocked') {
        FakeAudio.last!.play.mockRejectedValueOnce(new Error('NotAllowedError'));
        speech.flush(new Blob(['wav']));
        FakeAudio.last!.onerror?.();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(speechSynthesis.speak).toHaveBeenCalledTimes(1);

      vi.mocked(speechSynthesis.speak).mock.calls[0][0].onend!({} as SpeechSynthesisEvent);
      await vi.advanceTimersByTimeAsync(0);
      expect(isListening()).toBe(true);
    });

    it('the mini button needs something to send and works even if the browser does not stop', async () => {
      await start();
      refresh();
      expect(root.querySelector<HTMLButtonElement>('.voice-action')!.disabled).toBe(true);
      FakeRecognition.last!.say('mis citas');
      FakeRecognition.last!.stop = () => undefined;
      pressMini();
      expect(isListening()).toBe(false);
      await vi.advanceTimersByTimeAsync(STOP_TIMEOUT_MS);
      expect(http.expectOne(messagesUrl).request.body.message).toBe('mis citas');
    });

    it('can be interrupted while it answers', async () => {
      await start();
      FakeRecognition.last!.say('hola');
      pressMini();
      http.expectOne(messagesUrl).flush(answer);
      http.expectOne(speechUrl).flush(new Blob(['wav']));
      pressMini();
      await vi.advanceTimersByTimeAsync(0);
      expect(FakeAudio.last!.pause).toHaveBeenCalled();
      expect(isListening()).toBe(true);
    });

    it('sends a suggested option while it listens, without leaving the microphone open', async () => {
      await start();
      FakeRecognition.last!.say('hola');
      pressMini();
      http.expectOne(messagesUrl).flush(answer);
      http.expectOne(speechUrl).flush(new Blob(['wav']));
      FakeAudio.last!.onended!();
      await vi.advanceTimersByTimeAsync(0);
      refresh();
      const previous = FakeRecognition.last!;
      root.querySelector<HTMLButtonElement>('.voice-chip')!.click();
      expect(previous.onend).toBeNull();
      expect(stopTrack).toHaveBeenCalledTimes(2);
      expect(http.expectOne(messagesUrl).request.body.message).toBe('Sí');
    });

    it('ends the conversation with the main button', async () => {
      await start();
      FakeRecognition.last!.say('hola');
      pressMini();
      http.expectOne(messagesUrl).flush(answer);
      const speech = http.expectOne(speechUrl);
      press();
      refresh();
      expect(speech.cancelled).toBe(true);
      expect(root.querySelector('.voice-panel')).toBeNull();
      await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS);
      expect(FakeRecognition.created).toBe(1);
    });

    it('prefers a male browser voice of the same language', () => {
      const voice = (name: string, lang: string) => ({ name, lang }) as SpeechSynthesisVoice;
      const sabina = voice('Microsoft Sabina - Spanish (Mexico)', 'es-MX');
      const raul = voice('Microsoft Raul - Spanish (Mexico)', 'es-MX');
      const david = voice('Microsoft David - English', 'en-US');
      expect(browserVoice([david, sabina, raul], 'es-419')).toBe(raul);
      expect(browserVoice([david, sabina], 'es-419')).toBe(sabina);
      expect(browserVoice([voice('Google UK English Female', 'en-GB'), voice('Google UK English Male', 'en-GB')], 'en-US')?.name).toBe(
        'Google UK English Male',
      );
      expect(browserVoice([david], 'es-419')).toBeNull();
    });

    it('records and transcribes when the speech service of the browser fails', async () => {
      class FakeRecorder {
        state = 'inactive';
        mimeType = 'audio/webm';
        ondataavailable: ((event: { data: Blob }) => void) | null = null;
        onstop: (() => void) | null = null;
        start(): void {
          this.state = 'recording';
        }
        stop(): void {
          this.state = 'inactive';
          this.ondataavailable?.({ data: new Blob(['audio']) });
          this.onstop?.();
        }
      }
      vi.stubGlobal('MediaRecorder', FakeRecorder);
      await start();
      FakeRecognition.last!.onerror?.({ error: 'network' });
      FakeRecognition.last!.onend?.();
      expect(isListening()).toBe(true);
      expect(FakeRecognition.created).toBe(1);

      pressMini();
      http.expectOne(`${environment.apiBaseUrl}/assistant/transcriptions`).flush({ transcript: ' mis citas ' });
      expect(http.expectOne(messagesUrl).request.body.message).toBe('mis citas');
    });
  });
});
