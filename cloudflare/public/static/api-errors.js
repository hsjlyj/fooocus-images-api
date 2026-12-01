const cfRayPattern = /^[0-9a-f]{16}-[a-z]{3}$/i;
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function withRequestDetails(message, response) {
  if (!response) return message;
  const { status, headers } = response;
  const ray = headers.get("Cf-Ray");
  const id = headers.get("X-Fooocus-Request-Id");
  const requestNumber = cfRayPattern.test(ray) ? ray : requestIdPattern.test(id) ? id : null;
  const details = [];
  if (Number.isInteger(status) && status >= 100 && status <= 599) details.push(`HTTP ${status}`);
  if (requestNumber) details.push(`请求编号：${requestNumber}`);
  return details.length ? `${message}（${details.join(" · ")}）` : message;
}

// Shared generation errors. The code only selects local copy; never display response messages or codes.
export function generationFailure(code) {
  switch (code) {
    case "invalid_api_key": return "生图访问令牌无效，请重新输入。";
    case "authorization_not_configured": return "尚未配置生图访问令牌，请联系管理员。";
    case "origin_forbidden": return "请从当前工作室页面提交请求。";
    case "https_required": return "请使用 HTTPS 访问工作室。";
    case "method_not_allowed":
    case "not_found": return "当前接口不可用，请刷新工作室页面，或联系管理员检查部署。";
    case "internal_error": return "工作室服务暂时无法处理请求，请稍后手动重试。";
    case "rate_limited": return "请求过于频繁，请稍后手动重试。";
    case "rate_limit_unavailable": return "请求限流暂不可用，请联系管理员。";
    case "upstream_not_configured": return "生图服务未正确配置，请联系管理员检查部署变量与密钥。";
    case "upstream_rejected_request": return "上游生图接口拒绝了请求，请检查参数，或联系管理员检查模型与接口配置。";
    case "upstream_rate_limited": return "上游生图请求过于频繁或额度不足，请稍后手动重试。";
    case "upstream_timeout": return "上游生图接口响应超时，请稍后手动重试。";
    case "upstream_unavailable": return "无法获取上游生图接口的响应，请联系管理员检查服务与配置。";
    case "invalid_upstream_response": return "上游没有返回可用的同步图片结果，请联系管理员检查返回格式。";
    case "untrusted_image_url": return "上游返回了未受信任的图片链接，请联系管理员配置 Base64 返回或受信任的 HTTPS 结果域名。";
    case "image_download_failed": return "已取得上游图片链接，但下载失败；请联系管理员检查结果链接是否可访问。";
    case "image_download_timeout": return "已取得上游图片链接，但下载超时；请稍后手动重试。";
    case "invalid_upstream_image": return "返回的图像未通过 PNG、JPEG 或 WebP 校验，请联系管理员检查结果格式。";
    case "upstream_image_too_large": return "上游返回的图像超过允许的大小。";
    case "upstream_response_too_large": return "上游生图接口的响应超过允许的大小，请联系管理员。";
  }
}
