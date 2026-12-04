/**
 * 站内跳转组件。
 *
 * 文档 URL 来自构建期数据，是普通字符串，无法让 TanStack Router 在编译期
 * 推导出字面量类型。这里包一层 `<a>`：保留 href（可右键、可新标签页打开），
 * 普通左键点击时改用 router 导航，获得 SPA 体验。
 */

import { useNavigate } from "@tanstack/react-router";
import type { AnchorHTMLAttributes, MouseEvent, ReactNode } from "react";

export interface SmartLinkProps extends Omit<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  "href"
> {
  href: string;
  children: ReactNode;
}

export function SmartLink({ href, onClick, children, ...rest }: SmartLinkProps) {
  const navigate = useNavigate();

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    if (event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (rest.target && rest.target !== "_self") return;
    if (!href.startsWith("/") || href.startsWith("//")) return;

    event.preventDefault();
    const url = new URL(href, window.location.href);
    void navigate({
      to: url.pathname as never,
      hash: url.hash ? url.hash.slice(1) : undefined,
    });
  };

  return (
    <a href={href} onClick={handleClick} {...rest}>
      {children}
    </a>
  );
}
