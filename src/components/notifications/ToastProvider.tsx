"use client";

import { ToastContainer } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";

export function ToastProvider() {
  return (
    <ToastContainer
      position="top-right"
      autoClose={5000}
      hideProgressBar={false}
      newestOnTop
      closeOnClick
      rtl={false}
      pauseOnFocusLoss
      draggable
      pauseOnHover
      theme="light"
      toastClassName="!rounded-2xl !shadow-xl !border !border-zinc-200/80 dark:!border-zinc-800 dark:!bg-zinc-900 dark:!text-zinc-100 !text-xs"
    />
  );
}
