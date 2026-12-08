"use client";

import { useTheme } from "next-themes";
import { Toaster as Sonner, ToasterProps } from "sonner";

/** Same filled circle as Ant Design message.warning on the main site. Color comes from the warning toast styles. */
const WarningCircleIcon = (
  <svg viewBox="64 64 896 896" width="16" height="16" fill="currentColor" aria-hidden="true">
    <path d="M512 64C264.6 64 64 264.6 64 512s200.6 448 448 448 448-200.6 448-448S759.4 64 512 64zm-32 232c0-4.4 3.6-8 8-8h48c4.4 0 8 3.6 8 8v272c0 4.4-3.6 8-8 8h-48c-4.4 0-8-3.6-8-8V296zm32 440a48.01 48.01 0 010-96 48.01 48.01 0 010 96z" />
  </svg>
);

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme();

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      position="top-center"
      expand={false}
      richColors={true}
      closeButton={false}
      duration={3000}
      offset={12}
      style={
        {
          "--unified-bg": "var(--ant-basic-0)",
          "--unified-text": "var(--ant-basic-6)",
          "--unified-shadow": "0 3px 6px -4px rgba(0, 0, 0, 0.12), 0 6px 16px 0 rgba(0, 0, 0, 0.08), 0 9px 28px 8px rgba(0, 0, 0, 0.05)",
        } as React.CSSProperties
      }
      icons={{ warning: WarningCircleIcon }}
      {...props}
    />
  );
};

export { Toaster };
