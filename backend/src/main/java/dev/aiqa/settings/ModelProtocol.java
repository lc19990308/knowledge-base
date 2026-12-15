package dev.aiqa.settings;

import java.util.Arrays;
import java.util.List;
import java.util.Locale;

/**
 * 模型网关协议；id 是配置、接口与数据库迁移里持久化的字符串取值。
 *
 * <p>协议取值原本散在控制器白名单、适配器选择、判定器的三个分支与前端选项里；
 * 收到这里之后新增协议只需要改枚举和对应适配器。
 */
public enum ModelProtocol {
  OPENAI_COMPATIBLE("openai_compatible"),
  OPENAI_RESPONSES("openai_responses"),
  ANTHROPIC("anthropic");

  private final String id;

  ModelProtocol(String id) {
    this.id = id;
  }

  /** 协议在配置、接口与数据库中的字符串取值。 */
  public String id() {
    return id;
  }

  /** 是否属于 OpenAI 系协议：Bearer 鉴权与「本机 Magpie 放行」都按这一族判断。 */
  public boolean openAiFamily() {
    return this == OPENAI_COMPATIBLE || this == OPENAI_RESPONSES;
  }

  /** 按字符串取值查找协议；未知取值返回 null，由调用方决定回退或拒绝。 */
  public static ModelProtocol fromId(String value) {
    if (value == null) {
      return null;
    }
    String normalized = value.strip().toLowerCase(Locale.ROOT);
    for (ModelProtocol protocol : values()) {
      if (protocol.id.equals(normalized)) {
        return protocol;
      }
    }
    return null;
  }

  /** 所有受支持的协议 id，供接口校验与错误提示复用。 */
  public static List<String> ids() {
    return Arrays.stream(values()).map(ModelProtocol::id).toList();
  }
}
