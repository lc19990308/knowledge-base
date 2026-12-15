-- V101：模型协议新增 openai_responses（Responses API）。
-- 编号放在 V100（pgvector 迁移）之后：Flyway 不允许在已应用更高版本后再补低版本号迁移。
-- 背景：部分网关（本地 Magpie 代理、OpenAI 新版服务）只提供 /v1/responses，不再提供
-- /v1/chat/completions；沿用 openai_compatible 会直接 404。
-- 行为差异全部收敛在适配器里：系统提示走 instructions、文本在 output[].content[].text、
-- 流式增量只取 response.output_text.delta、用量字段是 input_tokens/output_tokens。
ALTER TABLE model_config DROP CONSTRAINT IF EXISTS model_config_protocol_check;

ALTER TABLE model_config
  ADD CONSTRAINT model_config_protocol_check
  CHECK (protocol IN ('openai_compatible', 'openai_responses', 'anthropic'));

COMMENT ON COLUMN model_config.protocol IS
  '模型协议：openai_compatible=chat/completions，openai_responses=responses，anthropic=Messages 原生';
