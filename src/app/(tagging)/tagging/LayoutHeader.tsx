"use client";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { cn } from "@/lib/utils";
import { useTranslations } from "next-intl";
import { usePathname } from "next/navigation";
import { getActiveMenuTitle } from "./AppSidebar";

export function LayoutHeader() {
  const pathname = usePathname();
  const t = useTranslations("Tagging") as (key: string) => string;

  const hidesPageTitle =
    pathname.startsWith("/tagging/brand") ||
    pathname.startsWith("/tagging/ip") ||
    pathname.startsWith("/tagging/person") ||
    pathname.startsWith("/tagging/product");

  const activeTitle = getActiveMenuTitle(pathname, t);

  return (
    <header
      className={cn(
        "mt-[22px] px-3 md:px-5",
        "flex w-full shrink-0 items-center justify-between gap-3 transition-[width,height] ease-linear group-has-[[data-collapsible=icon]]/sidebar-wrapper:h-12",
        hidesPageTitle && "md:hidden",
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <SidebarTrigger className="md:hidden" />
        {!hidesPageTitle && <h1 className="text-xl font-semibold">{activeTitle}</h1>}
      </div>
      <div id="tagging-header-actions" className="flex shrink-0 items-center gap-2" />
    </header>
  );
}
