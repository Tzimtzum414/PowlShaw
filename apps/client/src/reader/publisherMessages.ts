import type { PublisherStatus } from "@/ports/types";

export const publisherMessages: Record<PublisherStatus, string> = {
  restored: "已恢复原书排版",
  no_styles: "原书无特殊排版",
  partial_unavailable: "部分原书排版不可用",
  reselect_required: "请重新选择原书文件",
  parse_failed: "原书排版解析失败",
};
