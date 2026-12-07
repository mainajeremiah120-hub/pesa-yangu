"use strict";

function getPasskeyConfig() {
  const configuredOrigins = process.env.PASSKEY_ORIGINS
    ? process.env.PASSKEY_ORIGINS.split(",").map((origin) => origin.trim()).filter(Boolean)
    : process.env.FRONTEND_URL
      ? [process.env.FRONTEND_URL]
      : (process.env.CORS_ORIGINS || "http://localhost:5173").split(",").map((origin) => origin.trim()).filter(Boolean);
  const origins = configuredOrigins.map((origin) => new URL(origin).origin);
  const rpID = process.env.PASSKEY_RP_ID || new URL(origins[0]).hostname;
  return { origins, rpID };
}

module.exports = { getPasskeyConfig };
