export interface ModelRequest {
  systemPrompt: string;
  context: string;
  maxTokens: number;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}


export interface ModelResponse<T = unknown> {
  output: T;
  usage: ModelUsage | null;
}

export interface Model {
  generate(request: ModelRequest): Promise<ModelResponse>;
}