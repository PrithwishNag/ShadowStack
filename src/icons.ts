import type { ServiceType } from "./model";

/**
 * Original line pictograms for each service (24×24, white strokes on the
 * service colour). Deliberately not the AWS Architecture Icons: those are
 * AWS trademarks and only licensed for drawing diagrams, not for shipping in
 * a third-party tool.
 */
export const ICON_PATHS: Record<ServiceType, string> = {
  // A gateway: requests pass through a portal
  apigw: '<path d="M8 5 4 12l4 7"/><path d="m16 5 4 7-4 7"/><path d="M9.5 12h5"/><path d="m13 10 2 2-2 2"/>',
  // A queue: messages lined up, leaving on the right
  sqs: '<rect x="2.5" y="8" width="4" height="8" rx="1.2"/><rect x="8.5" y="8" width="4" height="8" rx="1.2"/><path d="M15.5 12h6"/><path d="m19 9.5 2.5 2.5-2.5 2.5"/>',
  // A topic: one message fans out to many
  sns: '<circle cx="5.5" cy="12" r="2.3"/><path d="M8 11 18 5.5"/><path d="M8.2 12H18.5"/><path d="m8 13 10 5.5"/><circle cx="19.5" cy="5" r="1.3"/><circle cx="20" cy="12" r="1.3"/><circle cx="19.5" cy="19" r="1.3"/>',
  // A function: lambda
  lambda: '<path d="M5.5 20 11 10"/><path d="M7.5 4h3L17 20h2.5"/>',
  // A bucket
  s3: '<path d="M4 7c0-1.7 3.6-3 8-3s8 1.3 8 3l-1.8 11c-.2 1.4-2.9 2.5-6.2 2.5s-6-1.1-6.2-2.5Z"/><path d="M4 7c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  // A table: a cylinder with item rows
  dynamodb: '<ellipse cx="12" cy="5.5" rx="7" ry="2.5"/><path d="M5 5.5v13c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-13"/><path d="M5 10c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/><path d="M5 14.5c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/>',
  // An event bus: one line, rules tap off it
  eventbridge: '<path d="M2.5 12h19"/><path d="M7 12V6.5"/><path d="M12 12v6"/><path d="M17 12V6.5"/><circle cx="7" cy="5" r="1.6"/><circle cx="12" cy="19.5" r="1.6"/><circle cx="17" cy="5" r="1.6"/>',
};

export const iconSvgInner = (type: ServiceType, stroke = "#fff") => `<g fill="none" stroke="${stroke}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[type]}</g>`;
