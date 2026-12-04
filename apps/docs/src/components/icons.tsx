/**
 * 分区图标映射。
 *
 * 导航配置里只存字符串（JSON 也能安全序列化），渲染时再映射到
 * lucide-react 组件。这样 `docs.json` 不需要包含 React 元素。
 */

import {
  Boxes,
  Cloud,
  Compass,
  Server,
  Wrench,
  Zap,
  type LucideProps,
} from "lucide-react";
import type { ComponentType } from "react";

const icons: Record<string, ComponentType<LucideProps>> = {
  compass: Compass,
  boxes: Boxes,
  cloud: Cloud,
  zap: Zap,
  server: Server,
  wrench: Wrench,
};

export function SectionIcon({ name, ...props }: { name: string } & LucideProps) {
  const Icon = icons[name] ?? Compass;
  return <Icon {...props} />;
}
