package dev.aiqa.settings;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

/**
 * 回答链路配置（{@code aiqa.answer.*}）：证据条数/截断长度与 listwise 精排开关。
 *
 * <p>判定器的相关性模式与超时不在这里：它们只服务判定流程，仍由判定器自己的 {@code @Value} 管理。
 */
@ConfigurationProperties(prefix = "aiqa.answer")
public record AnswerProperties(
    @DefaultValue("10") int evidenceMaxCount,
    @DefaultValue("800") int evidenceMaxChars,
    @DefaultValue("true") boolean rerank,
    @DefaultValue("10") int rerankCandidates) {}
