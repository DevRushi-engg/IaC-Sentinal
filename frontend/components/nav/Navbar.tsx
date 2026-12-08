"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { StatusDot } from "../ui/StatusDot";
import { Activity, ShieldAlert, Terminal, Sliders, Menu, X } from "lucide-react";
import { fetchHealth, getApiBaseUrl } from "@/lib/api";

export function Navbar() {
  const pathname = usePathname();
  const [utcTime, setUtcTime] = useState("");
  const [apiConnected, setApiConnected] = useState<boolean | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [isLocalApi, setIsLocalApi] = useState(false);

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    setIsLocalApi(getApiBaseUrl().includes("localhost:8000"));
    const updateTime = () => {
      const now = new Date();
      setUtcTime(now.toISOString().replace("T", " ").substring(0, 19) + " UTC");
    };
    updateTime();
    const interval = setInterval(updateTime, 1000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    const checkApi = async () => {
      try {
        await fetchHealth();
        setApiConnected(true);
      } catch {
        setApiConnected(false);
      }
    };
    checkApi();
    const interval = setInterval(checkApi, 10000);
    return () => clearInterval(interval);
  }, []);

  const navLinks = [
    { href: "/", label: "MISSION CONTROL", icon: Activity },
    { href: "/pipeline", label: "PIPELINE RUNNER", icon: Terminal },
    { href: "/reports", label: "DRIFT DEBRIEFS", icon: ShieldAlert },
    { href: "/settings", label: "CONFIG & POLICIES", icon: Sliders },
  ];

  return (
    <header className="sticky top-0 z-50 w-full border-b border-white/[0.08] bg-[#0a0a0a]/95 backdrop-blur-md">
      {/* Top telemetry ticker */}
      <div className="flex h-7 items-center justify-between px-4 border-b border-white/[0.04] text-[10px] font-mono tracking-[0.15em] text-[#71717a] bg-[#070707]">
        <div className="flex items-center gap-3">
          <span className="text-[#a1a1aa] flex items-center gap-1.5">
            <span className="inline-block w-1 h-1 bg-[#e61919]" />
            SYS: IAC-SENTINAL-01
          </span>
          <span className="hidden sm:inline">
            ENV: {isLocalApi ? "LOCAL DEV" : "CLOUD EDGE"}
          </span>
          <span className="hidden md:inline text-white/30">|</span>
          <span className="hidden md:inline">ENGINE: TERRAFORM + LLM</span>
        </div>
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2">
            <StatusDot
              color={apiConnected === null ? "amber" : apiConnected ? "green" : "red"}
              size="sm"
            />
            <span
              className={
                apiConnected === null
                  ? "text-[#f59e0b]"
                  : apiConnected
                  ? "text-[#22c55e]"
                  : "text-[#e61919]"
              }
            >
              {apiConnected === null
                ? "API CHECKING..."
                : apiConnected
                ? isLocalApi
                  ? "API ONLINE :8000"
                  : "API ONLINE"
                : "API DISCONNECTED"}
            </span>
          </div>
          <span className="text-white/30 hidden sm:inline">|</span>
          <span className="text-[#a1a1aa] hidden sm:inline">{utcTime}</span>
        </div>
      </div>

      {/* Main tactical navbar */}
      <div className="flex h-14 items-center justify-between px-4 lg:px-6">
        {/* Brand / Logo */}
        <div className="flex items-center gap-6">
          <Link href="/" className="flex items-center gap-2.5 group">
            {/* Crosshair / Sentinel Symbol */}
            <div className="w-7 h-7 border border-[#e61919] flex items-center justify-center relative bg-[#e61919]/10 group-hover:border-white transition-colors">
              <div className="w-1.5 h-1.5 bg-[#e61919] group-hover:bg-white" />
              <div className="absolute top-0 bottom-0 w-[1px] bg-[#e61919]/40" />
              <div className="absolute left-0 right-0 h-[1px] bg-[#e61919]/40" />
            </div>
            <div>
              <div className="font-mono text-sm font-bold tracking-[0.2em] text-[#eaeaea] group-hover:text-white flex items-center gap-1.5">
                IAC SENTINAL
                <span className="text-[9px] font-normal px-1 py-0.2 bg-[#e61919] text-white">v1.0</span>
              </div>
              <div className="text-[9px] font-mono tracking-wider text-[#71717a] hidden sm:block">
                TACTICAL DRIFT REMEDIATION
              </div>
            </div>
          </Link>

          {/* Nav items */}
          <nav className="hidden md:flex items-center space-x-1">
            {navLinks.map((item) => {
              const Icon = item.icon;
              const isActive = pathname === item.href || (item.href !== "/" && pathname.startsWith(item.href));
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`flex items-center gap-2 px-3 py-1.5 text-xs font-mono tracking-[0.08em] transition-all border ${
                    isActive
                      ? "bg-[#1f1f23] text-white border-white/20 shadow-sm"
                      : "text-[#888891] border-transparent hover:text-white hover:border-white/10 hover:bg-[#141414]"
                  }`}
                  style={{ borderRadius: "0px" }}
                >
                  <Icon className={`w-3.5 h-3.5 ${isActive ? "text-[#e61919]" : "text-[#71717a]"}`} />
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>

        {/* Quick actions & Mobile toggle */}
        <div className="flex items-center gap-2 sm:gap-3">
          <Link
            href="/pipeline"
            className="flex items-center gap-2 px-3 py-1.5 bg-[#e61919] hover:bg-[#c91414] text-white text-xs font-mono font-semibold tracking-wider transition-colors border border-transparent shadow-[0_0_15px_rgba(230,25,25,0.3)]"
            style={{ borderRadius: "0px" }}
          >
            <Terminal className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">RUN PIPELINE</span>
            <span className="sm:hidden">RUN</span>
          </Link>

          <button
            type="button"
            onClick={() => setMobileMenuOpen((prev) => !prev)}
            aria-label={mobileMenuOpen ? "Close navigation menu" : "Open navigation menu"}
            aria-expanded={mobileMenuOpen}
            className="md:hidden p-2 border border-white/15 bg-[#141414] text-[#eaeaea] hover:text-white hover:border-white/30 transition-colors"
          >
            {mobileMenuOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Mobile Navigation Drawer */}
      {mobileMenuOpen && (
        <nav
          aria-label="Mobile Navigation"
          className="md:hidden border-t border-white/[0.08] bg-[#0c0c0e] px-4 py-3 space-y-1.5"
        >
          {navLinks.map((item) => {
            const Icon = item.icon;
            const isActive =
              pathname === item.href ||
              (item.href !== "/" && pathname.startsWith(item.href));
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setMobileMenuOpen(false)}
                className={`flex items-center gap-3 px-3 py-2.5 text-xs font-mono tracking-[0.08em] border transition-colors ${
                  isActive
                    ? "bg-[#1f1f23] text-white border-white/20"
                    : "text-[#a1a1aa] border-white/5 hover:text-white hover:bg-[#141414]"
                }`}
              >
                <Icon
                  className={`w-4 h-4 ${
                    isActive ? "text-[#e61919]" : "text-[#71717a]"
                  }`}
                />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>
      )}
    </header>
  );
}
