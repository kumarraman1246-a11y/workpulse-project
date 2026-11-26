"use client";

import { useState, useEffect, useRef, useTransition, useCallback } from "react";
import { useRouter } from "next/navigation";
import { toast } from "react-toastify";
import {
  getNotificationsAction,
  markNotificationReadAction,
} from "@/lib/actions/notification";
import { getSocket } from "@/lib/socket/client";
import { useAppDispatch, useAppSelector } from "@/lib/store";
import {
  setNotifications,
  addNotification,
  markAsRead,
  markAllAsRead,
} from "@/lib/store/slices/notificationsSlice";

interface NotificationItem {
  id: string;
  userId: string;
  type: string;
  title: string;
  message: string;
  link?: string | null;
  read: boolean;
  createdAt: string;
}

export function NotificationBell() {
  const router = useRouter();
  const dispatch = useAppDispatch();
  const notifications = useAppSelector((state) => state.notifications.items);
  const unreadCount = useAppSelector((state) => state.notifications.unreadCount);

  const [isOpen, setIsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<"unread" | "all">("unread");
  const [isLoading, setIsLoading] = useState(false);
  const [, startTransition] = useTransition();
  const dropdownRef = useRef<HTMLDivElement>(null);
  const seenNotificationIdsRef = useRef<Set<string>>(new Set());
  const hasInitializedRef = useRef(false);
  const lastFetchedAtRef = useRef<number>(0);
  const isSocketConnectedRef = useRef<boolean>(false);

  const getNotificationTargetUrl = useCallback((n: NotificationItem): string | null => {
    if (n.link && n.link.trim().length > 0) {
      return n.link.trim();
    }
    switch (n.type) {
      case "NEW_MESSAGE":
        return "/messages";
      case "MILESTONE_SUBMITTED":
      case "MILESTONE_APPROVED":
      case "CONTRACT_STATUS":
        return "/contracts";
      case "INTERVIEW_INVITATION":
      case "INVITATION_ACCEPTED":
      case "INVITATION_DECLINED":
      case "HIRING_OFFER":
      case "PROPOSAL_RECEIVED":
      case "PROPOSAL_ACCEPTED":
        return "/dashboard";
      case "JOB_ALERT":
        return "/jobs";
      default:
        return "/dashboard";
    }
  }, []);

  const showLiveToast = useCallback(
    (n: NotificationItem) => {
      if (n.read || toast.isActive(n.id)) return;

      const targetUrl = getNotificationTargetUrl(n);
      const isSuccessType =
        n.type.includes("APPROVED") ||
        n.type.includes("ACCEPTED") ||
        n.type.includes("PAYMENT") ||
        n.type.includes("HIRED");

      const handleToastNavigate = () => {
        toast.dismiss(n.id);
        if (!n.read) {
          dispatch(markAsRead(n.id));
          setTimeout(() => {
            markNotificationReadAction({ notificationId: n.id }).catch(() => {});
          }, 120);
        }
        if (targetUrl) {
          router.push(targetUrl);
        }
      };

      const content = (
        <div className="flex flex-col gap-0.5 pr-1 cursor-pointer">
          <span className="font-bold text-zinc-900 dark:text-white text-xs leading-snug">
            {n.title}
          </span>
          <span className="text-zinc-600 dark:text-zinc-300 text-[11px] leading-snug line-clamp-2">
            {n.message}
          </span>
        </div>
      );

      const toastOpts = {
        toastId: n.id,
        onClick: handleToastNavigate,
      };

      if (isSuccessType) {
        toast.success(content, toastOpts);
      } else {
        toast.info(content, toastOpts);
      }
    },
    [dispatch, getNotificationTargetUrl, router]
  );

  const showLiveToastRef = useRef(showLiveToast);
  useEffect(() => {
    showLiveToastRef.current = showLiveToast;
  }, [showLiveToast]);

  const fetchNotifications = useCallback(async (force = false) => {
    // Only poll when the document is currently visible and online
    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      return;
    }
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      return;
    }

    // Skip if fetched very recently unless forced
    const now = Date.now();
    if (!force && lastFetchedAtRef.current && now - lastFetchedAtRef.current < 2500) {
      return;
    }
    lastFetchedAtRef.current = now;

    try {
      const res = await getNotificationsAction(40);
      if (res?.success && res.notifications) {
        if (hasInitializedRef.current) {
          for (const item of res.notifications) {
            if (!seenNotificationIdsRef.current.has(item.id)) {
              seenNotificationIdsRef.current.add(item.id);
              if (!item.read) {
                showLiveToastRef.current(item);
              }
            }
          }
        } else {
          res.notifications.forEach((item) => seenNotificationIdsRef.current.add(item.id));
          hasInitializedRef.current = true;
        }

        dispatch(
          setNotifications({
            items: res.notifications,
            unreadCount: res.unreadCount || 0,
          })
        );
      }
    } catch (err) {
      // Gracefully handle network hiccups or page unload interruptions
      if (err instanceof Error && (err.name === "AbortError" || err.message.includes("Failed to fetch"))) {
        return;
      }
      console.warn("[WorkPulse Notifications Warning]:", err instanceof Error ? err.message : "Polling interrupted");
    }
  }, [dispatch]);

  useEffect(() => {
    let ignore = false;

    async function loadInitial() {
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      try {
        lastFetchedAtRef.current = Date.now();
        const res = await getNotificationsAction(40);
        if (!ignore && res?.success && res.notifications) {
          res.notifications.forEach((item) => seenNotificationIdsRef.current.add(item.id));
          hasInitializedRef.current = true;
          dispatch(
            setNotifications({
              items: res.notifications,
              unreadCount: res.unreadCount || 0,
            })
          );
        }
      } catch (err) {
        if (!ignore) {
          if (err instanceof Error && (err.name === "AbortError" || err.message.includes("Failed to fetch"))) {
            return;
          }
          console.warn("[WorkPulse Notifications Warning]:", err instanceof Error ? err.message : "Initial load interrupted");
        }
      }
    }

    loadInitial();

    // Real-time Socket.IO subscription (never torn down by polling state changes)
    let cleanupSocket: (() => void) | null = null;
    getSocket().then((socket) => {
      if (!socket || ignore) return;

      isSocketConnectedRef.current = Boolean(socket.connected);

      const handleNewNotification = (incoming: NotificationItem) => {
        if (!seenNotificationIdsRef.current.has(incoming.id)) {
          seenNotificationIdsRef.current.add(incoming.id);
          dispatch(addNotification(incoming));
          showLiveToastRef.current(incoming);
        }
      };

      const handleSocketConnect = () => {
        isSocketConnectedRef.current = true;
        fetchNotifications(true);
      };

      const handleSocketDisconnect = () => {
        isSocketConnectedRef.current = false;
      };

      socket.on("notification:new", handleNewNotification);
      socket.on("connect", handleSocketConnect);
      socket.on("disconnect", handleSocketDisconnect);

      cleanupSocket = () => {
        socket.off("notification:new", handleNewNotification);
        socket.off("connect", handleSocketConnect);
        socket.off("disconnect", handleSocketDisconnect);
      };
    });

    // Tab visibility / focus sync
    const handleVisibilityOrFocus = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        fetchNotifications(true);
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    window.addEventListener("focus", handleVisibilityOrFocus);

    // Fast 3s fallback polling when Socket.IO is disconnected, 15s safety check when connected
    const interval = setInterval(() => {
      if (!isSocketConnectedRef.current) {
        fetchNotifications(true);
      } else if (Date.now() - lastFetchedAtRef.current >= 15000) {
        fetchNotifications(true);
      }
    }, 3000);

    return () => {
      ignore = true;
      if (cleanupSocket) cleanupSocket();
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      clearInterval(interval);
    };
  }, [dispatch, fetchNotifications]);

  // Close dropdown on outside click or escape
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(event.target as Node)
      ) {
        setIsOpen(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setIsOpen(false);
      }
    }

    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
      document.addEventListener("keydown", handleKeyDown);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen]);

  const handleToggle = () => {
    const nextState = !isOpen;
    setIsOpen(nextState);
    if (nextState) {
      fetchNotifications();
    }
  };

  const handleMarkAllRead = () => {
    startTransition(async () => {
      setIsLoading(true);
      // Optimistic Redux store update immediately
      dispatch(markAllAsRead());

      try {
        await markNotificationReadAction({ all: true });
      } catch (err) {
        console.error("Failed to mark all as read:", err);
        // Resync from server on failure
        fetchNotifications(true);
      } finally {
        setIsLoading(false);
      }
    });
  };

  const handleItemClick = (notification: NotificationItem) => {
    if (!notification.read) {
      // Optimistic Redux store update immediately (e.g. 8 -> 7)
      dispatch(markAsRead(notification.id));

      // Defer Server Action slightly so it never contends with Next.js App Router navigation
      setTimeout(() => {
        markNotificationReadAction({ notificationId: notification.id }).catch(
          (err) => {
            console.error("Failed to mark notification as read:", err);
          }
        );
      }, 100);
    }

    setIsOpen(false);

    const targetUrl = getNotificationTargetUrl(notification);
    if (targetUrl) {
      router.push(targetUrl);
    }
  };

  const formatTime = (dateStr: string) => {
    try {
      const date = new Date(dateStr);
      const now = new Date();
      const diffMs = now.getTime() - date.getTime();
      const diffMins = Math.floor(diffMs / 60000);
      if (diffMins < 1) return "Just now";
      if (diffMins < 60) return `${diffMins}m ago`;
      const diffHours = Math.floor(diffMins / 60);
      if (diffHours < 24) return `${diffHours}h ago`;
      const diffDays = Math.floor(diffHours / 24);
      return `${diffDays}d ago`;
    } catch {
      return "";
    }
  };

  // Filter based on active tab: "unread" displays ONLY unopened notifications
  const displayedNotifications =
    activeTab === "unread"
      ? notifications.filter((n) => !n.read)
      : notifications;

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        type="button"
        suppressHydrationWarning
        onClick={handleToggle}
        aria-label="View notifications"
        aria-expanded={isOpen}
        className="relative flex h-9 w-9 items-center justify-center rounded-full border border-zinc-200 bg-white text-zinc-600 hover:border-zinc-300 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:text-white transition-colors"
      >
        <svg
          className="h-4.5 w-4.5"
          fill="none"
          viewBox="0 0 24 24"
          strokeWidth="1.8"
          stroke="currentColor"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M14.857 17.082a23.848 23.848 0 0 0 5.454-1.31A8.967 8.967 0 0 1 18 9.75V9A6 6 0 0 0 6 9v.75a8.967 8.967 0 0 1-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 0 1-5.714 0m5.714 0a3 3 0 1 1-5.714 0"
          />
        </svg>

        {unreadCount > 0 && (
          <span className="absolute -top-1 -right-1 flex h-4.5 min-w-[18px] items-center justify-center rounded-full bg-emerald-600 px-1 text-[10px] font-bold text-white shadow-xs">
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>

      {isOpen && (
        <div
          className="absolute right-0 mt-2 w-80 sm:w-96 rounded-2xl border border-zinc-200 bg-white p-2 shadow-2xl dark:border-zinc-800 dark:bg-zinc-950 z-50 animate-in fade-in zoom-in-95 duration-100"
          role="region"
          aria-label="Notifications menu"
        >
          {/* Header */}
          <div className="flex items-center justify-between px-3 py-2 border-b border-zinc-100 dark:border-zinc-800/80">
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold text-zinc-900 dark:text-white uppercase tracking-wider">
                Notifications
              </span>
              {unreadCount > 0 && (
                <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
                  {unreadCount} new
                </span>
              )}
            </div>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={handleMarkAllRead}
                disabled={isLoading}
                className="text-[11px] font-medium text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300 disabled:opacity-50 transition-colors"
              >
                Mark all as read
              </button>
            )}
          </div>

          {/* Unread / All Filter Tabs */}
          <div className="flex items-center gap-1.5 px-2 py-1.5 border-b border-zinc-100 dark:border-zinc-800/60 bg-zinc-50/50 dark:bg-zinc-900/30 rounded-lg my-1">
            <button
              type="button"
              onClick={() => setActiveTab("unread")}
              className={`flex-1 flex items-center justify-center gap-1.5 py-1 text-xs font-semibold rounded-md transition-all ${
                activeTab === "unread"
                  ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-white"
                  : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
              }`}
            >
              <span>Unread</span>
              {unreadCount > 0 && (
                <span className="flex h-4 min-w-[16px] items-center justify-center rounded-full bg-emerald-600 px-1 text-[9px] font-bold text-white">
                  {unreadCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("all")}
              className={`flex-1 flex items-center justify-center py-1 text-xs font-semibold rounded-md transition-all ${
                activeTab === "all"
                  ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-white"
                  : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
              }`}
            >
              <span>All</span>
              <span className="text-[10px] text-zinc-400 ml-1">
                ({notifications.length})
              </span>
            </button>
          </div>

          {/* Notifications List */}
          <div className="max-h-80 overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800/50">
            {displayedNotifications.length === 0 ? (
              <div className="py-8 text-center px-4">
                <span className="text-2xl block mb-2">
                  {activeTab === "unread" ? "🎉" : "🔔"}
                </span>
                <p className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  {activeTab === "unread"
                    ? "You're all caught up!"
                    : "No notifications yet"}
                </p>
                <p className="text-[11px] text-zinc-400 dark:text-zinc-500 mt-1 max-w-xs mx-auto">
                  {activeTab === "unread"
                    ? "No unopened notifications. Switch to 'All' to review your past activity."
                    : "We will notify you when you receive new messages, proposals, or milestone updates."}
                </p>
              </div>
            ) : (
              displayedNotifications.map((n) => {
                const content = (
                  <div
                    className={`flex items-start gap-3 p-3 rounded-xl transition-colors ${
                      n.read
                        ? "text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-900"
                        : "bg-emerald-50/50 text-zinc-900 dark:bg-emerald-950/20 dark:text-zinc-100 hover:bg-emerald-50 dark:hover:bg-emerald-950/30"
                    }`}
                  >
                    <div className="mt-0.5 flex-shrink-0">
                      {n.type === "NEW_MESSAGE" ? (
                        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-300 text-xs shadow-xs">
                          💬
                        </span>
                      ) : n.type === "INTERVIEW_INVITATION" ? (
                        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-indigo-100 text-indigo-700 dark:bg-indigo-900/60 dark:text-indigo-300 text-xs shadow-xs">
                          🤝
                        </span>
                      ) : n.type === "INVITATION_ACCEPTED" ? (
                        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-300 text-xs shadow-xs">
                          🎉
                        </span>
                      ) : n.type === "INVITATION_DECLINED" ? (
                        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-rose-100 text-rose-700 dark:bg-rose-900/60 dark:text-rose-300 text-xs shadow-xs">
                          ✕
                        </span>
                      ) : n.type === "CONTRACT_STATUS" ? (
                        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-blue-100 text-blue-700 dark:bg-blue-900/60 dark:text-blue-300 text-xs shadow-xs">
                          📄
                        </span>
                      ) : n.type === "MILESTONE_APPROVED" ? (
                        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-green-100 text-green-700 dark:bg-green-900/60 dark:text-green-300 text-xs shadow-xs">
                          ✅
                        </span>
                      ) : n.type === "MILESTONE_SUBMITTED" ? (
                        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/60 dark:text-amber-300 text-xs shadow-xs">
                          📦
                        </span>
                      ) : (
                        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300 text-xs shadow-xs">
                          🔔
                        </span>
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-1">
                        <p
                          className={`text-xs truncate ${
                            !n.read ? "font-bold text-zinc-900 dark:text-white" : "font-medium"
                          }`}
                        >
                          {n.title}
                        </p>
                        <span className="text-[10px] text-zinc-400 whitespace-nowrap">
                          {formatTime(n.createdAt)}
                        </span>
                      </div>
                      <p className="text-[11px] text-zinc-500 dark:text-zinc-400 line-clamp-2 mt-0.5">
                        {n.message}
                      </p>
                    </div>
                    {!n.read && (
                      <span className="mt-1.5 h-2 w-2 rounded-full bg-emerald-600 flex-shrink-0" />
                    )}
                  </div>
                );

                return (
                  <button
                    key={n.id}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleItemClick(n);
                    }}
                    className="w-full text-left block focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-emerald-500 rounded-xl cursor-pointer"
                  >
                    {content}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
