import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

interface ChatMessage {
  id?: number;
  role: string;
  content: string;
  rawContent?: string;
}

const fixture = vi.hoisted(() => ({
  chat: {
    sendMessage: vi.fn(),
    cancelStreamingTurn: vi.fn(),
    state: { messages: [] as ChatMessage[], isStreaming: false },
  },
}));

vi.mock("@/features/chat/ChatStateAdapter", () => ({
  useChatStateAdapter: () => fixture.chat,
}));

import { EventBus } from "@/features/classroom/voice/model/event-bus";
import type { MouthController, MouthSnapshot } from "@/features/classroom/voice/model/mouth-controller";
import { SttRateLimiter } from "@/features/classroom/voice/model/stt-rate-limiter";
import type { EnergyVadOptions } from "@/features/classroom/voice/model/vad";
import type { AudioPlayerLike, NodeHandler } from "@/features/classroom/voice/transport/audio-output";
import type { TtsQueueOptions } from "@/features/classroom/voice/transport/tts-queue";
import {
  useVoiceSession,
  type VoiceCaptureLike,
  type VoiceClipLike,
  type VoiceOutputLike,
  type VoiceSessionDeps,
  type VoiceTtsLike,
  type VoiceVadLike,
} from "@/features/classroom/voice/useVoiceSession";

class FakeOutput implements VoiceOutputLike {
  monitor = null;
  sharedContext = { fake: "context" };
  state = "running";
  unlocked = false;
  stopped = 0;
  players = 0;

  async unlock(): Promise<boolean> {
    this.unlocked = true;
    return true;
  }

  stop(): number | null {
    this.stopped += 1;
    return 0;
  }

  createPlayer(url: string): AudioPlayerLike {
    this.players += 1;
    const el: AudioPlayerLike = {
      onplaying: null as NodeHandler,
      onended: null as NodeHandler,
      onerror: null as NodeHandler,
      preload: "auto",
      src: url,
      currentTime: 0,
      play() {
        queueMicrotask(() => el.onended?.());
      },
      pause() {},
      load() {},
      removeAttribute() {},
    };
    return el;
  }
}

class FakeCapture implements VoiceCaptureLike {
  analyser = { fftSize: 256, getFloatTimeDomainData: () => {} };
  started = 0;
  resets = 0;
  finalized = 0;
  stopped = 0;

  constructor(readonly clip: VoiceClipLike | null) {}

  async start() {
    this.started += 1;
    return this.analyser;
  }

  resetRecording(): void {
    this.resets += 1;
  }

  async finalizeClip(): Promise<VoiceClipLike | null> {
    this.finalized += 1;
    return this.clip;
  }

  stop(): void {
    this.stopped += 1;
  }
}

class FakeVad implements VoiceVadLike {
  static last: FakeVad | null = null;
  started = 0;
  stops = 0;
  playbackActive = false;
  playbackCalls: boolean[] = [];

  constructor(readonly options: EnergyVadOptions) {
    FakeVad.last = this;
  }

  start(): void {
    this.started += 1;
  }

  stop(): void {
    this.stops += 1;
  }

  setPlaybackActive(active: boolean): void {
    this.playbackActive = active;
    this.playbackCalls.push(active);
  }
}

class FakeTts implements VoiceTtsLike {
  static last: FakeTts | null = null;
  generation = 0;
  stops = 0;
  enqueued: Array<{ chunks: string[]; turnId: string | null; generation: number }> = [];

  constructor(readonly options: TtsQueueOptions) {
    FakeTts.last = this;
  }

  enqueue(
    chunks: string[] | string,
    opts: { turnId: string | null; generation?: number },
  ): void {
    this.enqueued.push({
      chunks: Array.isArray(chunks) ? chunks : [chunks],
      turnId: opts.turnId,
      generation: opts.generation ?? this.generation,
    });
  }

  stop(): void {
    this.stops += 1;
    this.generation += 1;
  }
}

class FakeMouth implements MouthController {
  ticks = 0;
  forced: string[] = [];
  releases = 0;
  disposed = 0;

  tick(): MouthSnapshot {
    this.ticks += 1;
    return {
      mouthOpen: 0.5,
      vowel: 0.2,
      open: true,
      reason: null,
      timestamp: null,
      frames: this.ticks,
    };
  }

  forceClose(motivo?: string | null): MouthSnapshot {
    this.forced.push(motivo ?? "");
    return this.snapshot();
  }

  release(): MouthSnapshot {
    this.releases += 1;
    return this.snapshot();
  }

  snapshot(): MouthSnapshot {
    return {
      mouthOpen: 0,
      vowel: 0,
      open: false,
      reason: null,
      timestamp: null,
      frames: 0,
    };
  }

  dispose(): void {
    this.disposed += 1;
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function makeHarness({
  transcricao = "Olá doutor, explora a derivada.",
  clip = true,
  slot = true,
  erroTranscricao = null,
}: {
  transcricao?: string;
  clip?: boolean;
  slot?: boolean;
  erroTranscricao?: Error | null;
} = {}) {
  const output = new FakeOutput();
  const audioClip: VoiceClipLike | null = clip
    ? {
        blob: new Blob(["wav"], { type: "audio/wav" }),
        durationMs: 1200,
        mimeType: "audio/wav",
        bytes: 3,
      }
    : null;
  const capture = new FakeCapture(audioClip);
  const transcribe = vi.fn(async () => {
    if (erroTranscricao) throw erroTranscricao;
    return transcricao;
  });
  const limiter = {
    waitForSlot: vi.fn(async () => slot),
    registerError: vi.fn(() => 6000),
  };
  const bus = new EventBus();
  const setSessionType = vi.fn(
    (type: "auto" | "playback" | "play-and-record") => ({
      supported: false,
      type: null,
      requested: type,
      error: null,
    }),
  );
  const mouth = new FakeMouth();
  const deps: VoiceSessionDeps = {
    bus,
    now: () => 1000,
    createOutput: () => output,
    createCapture: () => capture,
    createVad: (options) => new FakeVad(options),
    createTts: (options) => new FakeTts(options),
    createLimiter: () => limiter,
    createMouth: () => mouth,
    transcribe,
    setSessionType,
  };
  const types: string[] = [];
  bus.on("*", (event) => types.push(event.type));
  return { deps, output, capture, transcribe, limiter, bus, mouth, setSessionType, types };
}

async function falar(h: ReturnType<typeof makeHarness>, result: { current: { start(): Promise<void> } }) {
  await act(async () => {
    await result.current.start();
  });
  const vad = FakeVad.last;
  expect(vad).not.toBeNull();
  await act(async () => {
    vad?.options.onSpeechStart?.({ at: 1000, rms: 0.2, playbackActive: false });
    vad?.options.onSpeechEnd?.({ at: 1500, reason: "hangover", durationMs: 1200 });
  });
  await waitFor(() => expect(h.capture.finalized).toBe(1));
}

beforeEach(() => {
  fixture.chat.sendMessage.mockReset();
  fixture.chat.cancelStreamingTurn.mockReset();
  fixture.chat.state.messages = [];
  fixture.chat.state.isStreaming = false;
  FakeVad.last = null;
  FakeTts.last = null;
});

describe("useVoiceSession", () => {
  it("deduplica starts enquanto a permissão do microfone está pendente", async () => {
    const h = makeHarness();
    const permission = deferred<Awaited<ReturnType<FakeCapture["start"]>>>();
    h.capture.start = vi.fn(() => {
      h.capture.started += 1;
      return permission.promise;
    });
    const { result } = renderHook(() => useVoiceSession(h.deps));
    let firstStart!: Promise<void>;

    act(() => {
      firstStart = result.current.start();
      void result.current.start();
    });
    await waitFor(() => expect(h.capture.started).toBe(1));
    expect(FakeVad.last).toBeNull();

    await act(async () => {
      permission.resolve(h.capture.analyser);
      await firstStart;
    });
    expect(h.capture.started).toBe(1);
    expect(FakeVad.last?.started).toBe(1);
  });

  it("para uma captura tardia quando a sessão é interrompida durante a permissão", async () => {
    const h = makeHarness();
    const permission = deferred<Awaited<ReturnType<FakeCapture["start"]>>>();
    h.capture.start = vi.fn(() => {
      h.capture.started += 1;
      return permission.promise;
    });
    const { result } = renderHook(() => useVoiceSession(h.deps));
    let pendingStart!: Promise<void>;

    act(() => {
      pendingStart = result.current.start();
    });
    await waitFor(() => expect(h.capture.started).toBe(1));
    act(() => result.current.stop());

    await act(async () => {
      permission.resolve(h.capture.analyser);
      await pendingStart;
    });
    expect(FakeVad.last).toBeNull();
    expect(h.capture.stopped).toBe(1);
    expect(h.setSessionType).toHaveBeenLastCalledWith("playback");
    expect(result.current.phase).toBe("idle");
  });

  it("cancela a inicialização pendente quando a sessão é interrompida", async () => {
    const h = makeHarness();
    const permission = deferred<Awaited<ReturnType<FakeCapture["start"]>>>();
    h.capture.start = vi.fn(() => {
      h.capture.started += 1;
      return permission.promise;
    });
    const { result } = renderHook(() => useVoiceSession(h.deps));
    let pendingStart!: Promise<void>;

    act(() => {
      pendingStart = result.current.start();
    });
    await waitFor(() => expect(h.capture.started).toBe(1));
    act(() => result.current.interrupt());
    expect(h.capture.stopped).toBeGreaterThanOrEqual(1);
    expect(h.output.stopped).toBeGreaterThanOrEqual(1);

    await act(async () => {
      permission.resolve(h.capture.analyser);
      await pendingStart;
    });
    await waitFor(() => expect(result.current.phase).toBe("interrupted"));
    expect(h.capture.stopped).toBe(1);
    expect(FakeVad.last).toBeNull();
    expect(h.setSessionType).toHaveBeenLastCalledWith("playback");
  });

  it("a segunda alternância cancela a inicialização pendente", async () => {
    const h = makeHarness();
    const permission = deferred<Awaited<ReturnType<FakeCapture["start"]>>>();
    h.capture.start = vi.fn(() => {
      h.capture.started += 1;
      return permission.promise;
    });
    const { result } = renderHook(() => useVoiceSession(h.deps));

    act(() => result.current.toggleMic());
    await waitFor(() => expect(h.capture.started).toBe(1));
    act(() => result.current.toggleMic());
    expect(h.capture.stopped).toBeGreaterThanOrEqual(1);

    await act(async () => {
      permission.resolve(h.capture.analyser);
      await permission.promise;
    });
    await waitFor(() => expect(result.current.phase).toBe("idle"));
    expect(h.capture.stopped).toBe(1);
    expect(FakeVad.last).toBeNull();
    expect(h.setSessionType).toHaveBeenLastCalledWith("playback");
  });

  it.each(["stop", "interrupt"] as const)(
    "permite reiniciar após %s antes de concluir a tentativa cancelada",
    async (action) => {
      const h = makeHarness();
      const firstPermission = deferred<Awaited<ReturnType<FakeCapture["start"]>>>();
      const secondPermission = deferred<Awaited<ReturnType<FakeCapture["start"]>>>();
      const firstCapture = h.capture;
      const secondCapture = new FakeCapture(null);
      const secondOutput = new FakeOutput();
      firstCapture.start = vi.fn(() => {
        firstCapture.started += 1;
        return firstPermission.promise;
      });
      secondCapture.start = vi.fn(() => {
        secondCapture.started += 1;
        return secondPermission.promise;
      });
      const { result } = renderHook(() => useVoiceSession(h.deps));
      let firstStart!: Promise<void>;
      let secondStart!: Promise<void>;

      act(() => {
        firstStart = result.current.start();
      });
      await waitFor(() => expect(firstCapture.started).toBe(1));
      if (action === "stop") act(() => result.current.stop());
      else act(() => result.current.interrupt());

      h.deps.createCapture = () => secondCapture;
      h.deps.createOutput = () => secondOutput;
      act(() => {
        secondStart = result.current.start();
      });
      await waitFor(() => expect(secondCapture.started).toBe(1));
      expect(h.setSessionType).toHaveBeenLastCalledWith("play-and-record");

      await act(async () => {
        firstPermission.resolve(firstCapture.analyser);
        await firstStart;
      });
      expect(h.setSessionType).toHaveBeenLastCalledWith("play-and-record");
      expect(secondOutput.stopped).toBe(0);
      expect(secondCapture.stopped).toBe(0);

      act(() => void result.current.start());
      expect(secondCapture.start).toHaveBeenCalledTimes(1);

      await act(async () => {
        secondPermission.resolve(secondCapture.analyser);
        await secondStart;
      });
      expect(FakeVad.last?.started).toBe(1);
      expect(result.current.phase).toBe("listening");
    },
  );

  it.each([
    { action: "stop" as const, oldCompletion: "resolve" as const },
    { action: "interrupt" as const, oldCompletion: "reject" as const },
  ])(
    "does not let stale $oldCompletion from $action cancel a reused capture instance",
    async ({ action, oldCompletion }) => {
      const h = makeHarness();
      const firstPermission = deferred<Awaited<ReturnType<FakeCapture["start"]>>>();
      const secondPermission = deferred<Awaited<ReturnType<FakeCapture["start"]>>>();
      h.capture.start = vi.fn()
        .mockImplementationOnce(() => firstPermission.promise)
        .mockImplementationOnce(() => secondPermission.promise);
      const { result } = renderHook(() => useVoiceSession(h.deps));
      let firstStart!: Promise<void>;
      let secondStart!: Promise<void>;

      act(() => {
        firstStart = result.current.start();
      });
      await waitFor(() => expect(h.capture.start).toHaveBeenCalledTimes(1));
      if (action === "stop") act(() => result.current.stop());
      else act(() => result.current.interrupt());
      expect(h.capture.stopped).toBe(1);
      expect(h.output.stopped).toBe(1);

      act(() => {
        secondStart = result.current.start();
      });
      await waitFor(() => expect(h.capture.start).toHaveBeenCalledTimes(2));

      await act(async () => {
        if (oldCompletion === "resolve") {
          firstPermission.resolve(h.capture.analyser);
        } else {
          firstPermission.reject(new Error("cancelled old permission"));
        }
        await firstStart;
      });
      expect(h.capture.stopped).toBe(1);
      expect(h.output.stopped).toBe(1);
      expect(h.setSessionType).toHaveBeenLastCalledWith("play-and-record");

      await act(async () => {
        secondPermission.resolve(h.capture.analyser);
        await secondStart;
      });
      expect(h.capture.stopped).toBe(1);
      expect(h.output.stopped).toBe(1);
      expect(FakeVad.last?.started).toBe(1);
      expect(result.current.phase).toBe("listening");

      act(() => result.current.stop());
      expect(h.capture.stopped).toBe(2);
      expect(h.output.stopped).toBe(2);
    },
  );

  it.each(["stop", "interrupt", "unmount"] as const)(
    "descarta a transcrição que termina depois de %s",
    async (action) => {
      const h = makeHarness();
      const transcription = deferred<string>();
      h.transcribe.mockImplementation(() => transcription.promise);
      const { result, unmount } = renderHook(() => useVoiceSession(h.deps));

      await falar(h, result);
      await waitFor(() => expect(h.transcribe).toHaveBeenCalledTimes(1));
      if (action === "stop") act(() => result.current.stop());
      else if (action === "interrupt") act(() => result.current.interrupt());
      else unmount();

      await act(async () => {
        transcription.resolve("Texto atrasado que não deve ser enviado.");
        await transcription.promise;
      });
      expect(fixture.chat.sendMessage).not.toHaveBeenCalled();
    },
  );

  it("limpa a saída e restaura playback se a captura falha após adquirir o microfone", async () => {
    const h = makeHarness();
    h.capture.start = vi.fn(async () => {
      h.capture.started += 1;
      throw new Error("falha ao conectar processador de áudio");
    });
    const { result } = renderHook(() => useVoiceSession(h.deps));

    await act(async () => {
      await result.current.start();
    });

    expect(h.capture.stopped).toBe(1);
    expect(h.output.stopped).toBe(1);
    expect(h.setSessionType).toHaveBeenLastCalledWith("playback");
    expect(result.current.phase).toBe("error");
  });

  it("não agenda TTS quando a sessão é parada antes de executar a microtask", async () => {
    const h = makeHarness();
    const { result, rerender } = renderHook(() => useVoiceSession(h.deps));
    await falar(h, result);
    await waitFor(() => expect(fixture.chat.sendMessage).toHaveBeenCalled());

    const queued: Array<() => void> = [];
    const queueMicrotask = vi.spyOn(globalThis, "queueMicrotask").mockImplementation((callback) => {
      queued.push(callback);
    });
    fixture.chat.state.messages = [
      { id: 22, role: "assistant", content: "Resposta que não deve tocar." },
    ];
    act(() => rerender());
    expect(queued.length).toBeGreaterThan(0);
    act(() => result.current.stop());
    queueMicrotask.mockRestore();
    queued.forEach((callback) => callback());

    expect(FakeTts.last).toBeNull();
  });

  it("fala → transcrição corrigida → sendMessage, com contexto e sessão compartilhados", async () => {
    const h = makeHarness();
    const { result } = renderHook(() => useVoiceSession(h.deps));

    await falar(h, result);

    await waitFor(() =>
      expect(fixture.chat.sendMessage).toHaveBeenCalledWith(
        "Olá tutor, explora a derivada.",
      ),
    );
    expect(h.output.unlocked).toBe(true);
    expect(h.capture.started).toBe(1);
    expect(h.capture.resets).toBe(1);
    expect(h.setSessionType).toHaveBeenCalledWith("playback");
    expect(h.setSessionType).toHaveBeenCalledWith("play-and-record");
    expect(h.limiter.waitForSlot).toHaveBeenCalledTimes(1);
    expect(h.types).toEqual(
      expect.arrayContaining(["speech-start", "speech-end", "clip", "transcription"]),
    );
    // Nenhum texto bruto é publicado no barramento.
    expect(h.types).not.toContain("log");
    expect(result.current.metrics.transcricoes).toBe(1);
  });

  it("resposta final → TTS uma única vez, player da saída e anti-eco ligado", async () => {
    const h = makeHarness();
    const { result, rerender } = renderHook(() => useVoiceSession(h.deps));
    await falar(h, result);
    await waitFor(() => expect(fixture.chat.sendMessage).toHaveBeenCalled());

    fixture.chat.state.isStreaming = true;
    fixture.chat.state.messages = [{ id: 1, role: "user", content: "pergunta" }];
    rerender();
    expect(FakeTts.last).toBeNull();

    fixture.chat.state.isStreaming = false;
    fixture.chat.state.messages = [
      { id: 1, role: "user", content: "pergunta" },
      {
        id: 2,
        role: "assistant",
        content: "**Derivada** mede a taxa de variação. Ela é usada em física.",
        rawContent: "Derivada mede a taxa de variação. Ela é usada em física.",
      },
    ];
    await act(async () => {
      rerender();
    });

    const tts = FakeTts.last;
    expect(tts).not.toBeNull();
    expect(tts?.enqueued).toHaveLength(1);
    expect(tts?.enqueued[0]?.turnId).toBe("2");
    expect(tts?.enqueued[0]?.chunks.length).toBeGreaterThan(0);
    expect(result.current.phase).toBe("explaining");
    expect(FakeVad.last?.playbackCalls).toContain(true);
    expect(h.types).toContain("phase");

    // Um re-render com o mesmo conteúdo não sintetiza de novo.
    fixture.chat.state.messages = [...fixture.chat.state.messages];
    rerender();
    expect(tts?.enqueued).toHaveLength(1);

    // O player vem do WebAudioOutput compartilhado.
    h.output.players = 0;
    tts?.options.playerFactory?.("blob:fake");
    expect(h.output.players).toBe(1);
    expect(result.current.getAmplitude()).toEqual({ mouthOpen: 0.5, vowel: 0.2 });
  });

  it("barge-in cancela o turno, para saída/TTS, incrementa geração e trava a boca", async () => {
    const h = makeHarness();
    const { result, rerender } = renderHook(() => useVoiceSession(h.deps));
    await falar(h, result);
    await waitFor(() => expect(fixture.chat.sendMessage).toHaveBeenCalled());
    fixture.chat.state.isStreaming = false;
    fixture.chat.state.messages = [
      {
        id: 9,
        role: "assistant",
        content: "Resposta longa o bastante para falar.",
        rawContent: "Resposta longa o bastante para falar.",
      },
    ];
    await act(async () => {
      rerender();
    });
    await waitFor(() => expect(result.current.phase).toBe("explaining"));

    const tts = FakeTts.last;
    expect(tts).not.toBeNull();
    const generationAntes = tts?.generation ?? 0;

    const stopsOutput = h.output.stopped;
    act(() => result.current.interrupt());

    expect(fixture.chat.cancelStreamingTurn).toHaveBeenCalled();
    expect(h.output.stopped).toBe(stopsOutput + 1);
    expect(tts?.stops).toBe(1);
    expect(tts?.generation).toBe(generationAntes + 1);
    expect(FakeVad.last?.playbackActive).toBe(false);
    expect(h.mouth.forced).toContain("barge-in");
    expect(result.current.phase).toBe("interrupted");
    expect(h.types).toContain("interrupted");
  });

  it("sem slot de STT ou alucinação: descarta sem turno novo", async () => {
    const bloqueado = makeHarness({ slot: false });
    const a = renderHook(() => useVoiceSession(bloqueado.deps));
    await falar(bloqueado, a.result);
    await waitFor(() => expect(bloqueado.types).toContain("transcricao-descartada"));
    expect(fixture.chat.sendMessage).not.toHaveBeenCalled();

    const alucinacao = makeHarness({ transcricao: "Obrigados por assistir." });
    const b = renderHook(() => useVoiceSession(alucinacao.deps));
    await falar(alucinacao, b.result);
    await waitFor(() => expect(alucinacao.types).toContain("transcricao-descartada"));
    expect(fixture.chat.sendMessage).not.toHaveBeenCalled();
    expect(b.result.current.metrics.descartesTranscricao).toBe(1);
  });

  it("429 de STT devolve o slot e aplica cooldown sem trocar a fase", async () => {
    const h = makeHarness({
      erroTranscricao: new Error("STT falhou (HTTP 429): Please try again in 6s"),
    });
    const real = new SttRateLimiter({ now: () => 1000 });
    h.deps.createLimiter = () => real;
    const { result } = renderHook(() => useVoiceSession(h.deps));

    await falar(h, result);

    await waitFor(() => expect(real.debug.slotsEmJanela).toBe(0));
    expect(real.debug.cooldownMs).toBe(6000);
    expect(h.types).toEqual(expect.arrayContaining(["aviso", "metric"]));
    expect(result.current.phase).toBe("thinking");
    expect(fixture.chat.sendMessage).not.toHaveBeenCalled();
  });

  it("não fala a resposta antiga presente no envio; fala a nova exatamente uma vez", async () => {
    const antiga = {
      id: 1,
      role: "assistant",
      content: "Resposta antiga",
      rawContent: "Resposta antiga",
    };
    fixture.chat.state.messages = [antiga];
    fixture.chat.state.isStreaming = false;
    const h = makeHarness();
    const { result, rerender } = renderHook(() => useVoiceSession(h.deps));

    await act(async () => {
      rerender();
    });
    expect(FakeTts.last).toBeNull();

    await falar(h, result);
    await waitFor(() => expect(fixture.chat.sendMessage).toHaveBeenCalled());
    // O efeito pode rodar antes do novo stream: a resposta antiga não é falada.
    await act(async () => {
      rerender();
    });
    expect(FakeTts.last).toBeNull();

    fixture.chat.state.messages = [
      antiga,
      {
        id: 2,
        role: "assistant",
        content: "Nova resposta do tutor.",
        rawContent: "Nova resposta do tutor.",
      },
    ];
    await act(async () => {
      rerender();
    });
    await waitFor(() => expect(FakeTts.last?.enqueued).toHaveLength(1));

    fixture.chat.state.messages = [...fixture.chat.state.messages];
    rerender();
    expect(FakeTts.last?.enqueued).toHaveLength(1);
  });
});
