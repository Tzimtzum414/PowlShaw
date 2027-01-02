/** 原书注释和索引可独立使用。缺失提示只用于界面，不能充当注释正文。 */
export const readingNoteCopy = {
  originalNote: "原注",
  translatorNote: "译注",
  note: "注释",
  index: "索引",
  endnotes: "章末注释",
  missing: "原注缺失",
  missingHint: "未找到与这个注号对应的原注。",
  missingReference: "未找到对应的正文位置。",
  sourceUnavailable: "缺少原书文件，无法重新解析。",
  reparse: "重新解析",
  viewOriginal: "查看原文",
  backToText: "返回正文",
  backToNote: "返回章末注释",
  chooseCandidate: "请选择出处",
  multipleCandidates: "可能的出处",
  source: "出处",
  close: "关闭",
} as const;

/** 共读成员的批注。分页书沿用阅读页传入的本页批注名称。 */
export const readerAnnotationCopy = {
  heading: "读者批注",
  quote: "划线批注",
  chapter: "整章批注",
  empty: (label: string) => `暂无${label}`,
  readOnly: "当前无法添加批注。",
  noSelection: "选中正文后即可添加划线批注。",
  selectedText: "已选文字",
  clearSelection: "取消选择",
  quotePlaceholder: "写批注（选填）",
  chapterPlaceholder: "写批注（必填）",
} as const;
