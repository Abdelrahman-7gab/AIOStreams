// The parts of sherpa-onnx-node (speech recognition) that subtitle sync uses;
// the package ships JavaScript without types.
declare module 'sherpa-onnx-node' {
  export interface OfflineRecognizerResult {
    text: string;
    tokens: string[];
    /** When each token starts, in seconds from the start of the audio. */
    timestamps: number[];
  }
  export interface OfflineStream {
    acceptWaveform(audio: { sampleRate: number; samples: Float32Array }): void;
  }
  export class OfflineRecognizer {
    static createAsync(config: unknown): Promise<OfflineRecognizer>;
    createStream(): OfflineStream;
    decodeAsync(stream: OfflineStream): Promise<OfflineRecognizerResult>;
  }
}
