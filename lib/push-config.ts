import { atFormerAddress, SERVICE_API } from "./service";
// Reminders belong to the address that created them: installations from the
// former address keep their Cloudflare worker, all others use the home server.
// No credentials belong in frontend configuration.
export const PUSH_API = atFormerAddress()
  ? "https://leseweg-erinnerungen.tobidom01.workers.dev"
  : SERVICE_API;
