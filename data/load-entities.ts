import type { EntityConfig } from "./types";
import registry from "./entity-registry.json";
import aiEvents from "./entities/ai-events.json";
import anthropicTeam from "./entities/anthropic-team.json";
import apiTeam from "./entities/api-team.json";
import claudeProduct from "./entities/claude-product.json";
import openaiTeam from "./entities/openai-team.json";
import deepseekTeam from "./entities/deepseek-team.json";
import vllmTeam from "./entities/vllm-team.json";
import mistralTeam from "./entities/mistral-team.json";
import xaiTeam from "./entities/xai-team.json";
import googleDeepmindTeam from "./entities/google-deepmind-team.json";
import radixarkTeam from "./entities/radixark-team.json";
import metaAiTeam from "./entities/meta-ai-team.json";
import bytedanceSeedTeam from "./entities/bytedance-seed-team.json";
import minimaxTeam from "./entities/minimax-team.json";
import moonshotTeam from "./entities/moonshot-team.json";
import zaiTeam from "./entities/zai-team.json";
import nvidiaAiTeam from "./entities/nvidia-ai-team.json";
import huggingfaceTeam from "./entities/huggingface-team.json";
import cognitionTeam from "./entities/cognition-team.json";

const entityByFile: Record<string, EntityConfig> = {
  "ai-events.json": aiEvents as EntityConfig,
  "anthropic-team.json": anthropicTeam as EntityConfig,
  "api-team.json": apiTeam as EntityConfig,
  "claude-product.json": claudeProduct as EntityConfig,
  "openai-team.json": openaiTeam as EntityConfig,
  "deepseek-team.json": deepseekTeam as EntityConfig,
  "vllm-team.json": vllmTeam as EntityConfig,
  "google-deepmind-team.json": googleDeepmindTeam as EntityConfig,
  "xai-team.json": xaiTeam as EntityConfig,
  "mistral-team.json": mistralTeam as EntityConfig,
  "radixark-team.json": radixarkTeam as EntityConfig,
  "meta-ai-team.json": metaAiTeam as EntityConfig,
  "bytedance-seed-team.json": bytedanceSeedTeam as EntityConfig,
  "minimax-team.json": minimaxTeam as EntityConfig,
  "moonshot-team.json": moonshotTeam as EntityConfig,
  "zai-team.json": zaiTeam as EntityConfig,
  "nvidia-ai-team.json": nvidiaAiTeam as EntityConfig,
  "huggingface-team.json": huggingfaceTeam as EntityConfig,
  "cognition-team.json": cognitionTeam as EntityConfig,
};

export function loadEntitiesFromRegistry(): EntityConfig[] {
  const files = registry.entities;
  return files.map((filename) => {
    const entity = entityByFile[filename];
    if (!entity) {
      throw new Error(
        `entity-registry.json lists "${filename}" but it is not registered in data/load-entities.ts`,
      );
    }
    return entity;
  });
}
