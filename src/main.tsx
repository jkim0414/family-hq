import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { Analytics } from "@vercel/analytics/react";
import App from "./App";
import { DataProvider } from "./dataStore";
import "./index.css";

// A new build reaches this phone as a new service worker (registered by the build's own script).
// Ask for it whenever the app comes back to the front, and switch to it at a moment that costs
// nothing: not while something typed is waiting to be sent or saved.
if ("serviceWorker" in navigator) {
  const hadWorker = !!navigator.serviceWorker.controller; // false on first install: nothing to switch from
  let newBuild = false;
  const midEntry = () => Array.from(document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>("textarea, input")).some((el) => !/^(checkbox|radio|file|hidden|button|submit)$/.test(el.type) && !!el.value);
  const switchOver = () => {
    if (newBuild && !midEntry()) window.location.reload();
  };
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    newBuild = hadWorker;
    switchOver();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") navigator.serviceWorker.getRegistration().then((r) => r?.update()).catch(() => {});
    switchOver();
  });
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <DataProvider>
        <App />
      </DataProvider>
    </BrowserRouter>
    <Analytics />
  </React.StrictMode>
);
