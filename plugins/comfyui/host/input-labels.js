// The workflow picker and conversation search use the same names for detected inputs.
const labels = new Map([
  ['Image', '图片'],
  ['Scene image', '场景图'],
  ['Product image', '商品图'],
  ['Product detail', '商品补充图'],
  ['Model image', '模特图'],
  ['Reference image', '参考图'],
  ['Garment mask', '服装遮罩'],
  ['Face mask', '脸部遮罩'],
  ['Repair image', '修复图'],
  ['Mask image', '遮罩图'],
  ['Prompt', '提示词'],
  ['Negative prompt', '反向提示词'],
  ['Width', '宽度'],
  ['Height', '高度'],
  ['Seed', '随机种子'],
  ['Image count', '出图张数'],
  ['Variation ID', '生成批次编号'],
  ['Resolution', '清晰度'],
  ['Quality', '画质'],
  ['Aspect ratio', '宽高比'],
  ['Garment details', '服装细节'],
  ['Composition policy', '构图处理方式'],
  ['Repair policy', '返修模式'],
  ['Face scope', '面部处理范围'],
])

export function chineseInputLabel(label) {
  if (!label) return undefined
  const base = label.replace(/(?: \d+)+$/u, '')
  const translated = labels.get(base)
  return translated && translated + label.slice(base.length)
}
