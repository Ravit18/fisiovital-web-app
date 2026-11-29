import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { provideTranslateService } from '@ngx-translate/core';
import { environment } from '../../../../environments/environment';
import { MAX_TURN_MS, PAUSE_MS, START_TIMEOUT_MS, VoiceAssistant, routeFor } from './voice-assistant';

const messagesUrl = `${environment.apiBaseUrl}/assistant/messages`;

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
      root.querySelector<HTMLButtonElement>('.voice-fab')!.click();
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
      press();
      const request = http.expectOne(messagesUrl);
      refresh();
      root.querySelector<HTMLButtonElement>('.voice-panel__close')!.click();
      await start();
      request.flush({ conversationId: 9, reply: 'Hola', source: 'AI', choices: [], action: null });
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

      press();
      http.expectOne(`${environment.apiBaseUrl}/assistant/transcriptions`).flush({ transcript: ' mis citas ' });
      expect(http.expectOne(messagesUrl).request.body.message).toBe('mis citas');
    });
  });
});
