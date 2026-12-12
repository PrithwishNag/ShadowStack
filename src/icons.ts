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
  // A load balancer: one entry point splitting into three targets
  alb: '<circle cx="5" cy="12" r="2.3"/><path d="M7.3 12H11"/><path d="M11 12c3 0 3-6 6.5-6"/><path d="M11 12h6.5"/><path d="M11 12c3 0 3 6 6.5 6"/><path d="m16 4.2 2 1.8-2 1.8"/><path d="m16 10.2 2 1.8-2 1.8"/><path d="m16 16.2 2 1.8-2 1.8"/>',
  // A server: two rack units with status lights
  ec2: '<rect x="3.5" y="4.5" width="17" height="6.5" rx="1.5"/><rect x="3.5" y="13" width="17" height="6.5" rx="1.5"/><path d="M7 7.75h.01"/><path d="M7 16.25h.01"/><path d="M11 7.75h6"/><path d="M11 16.25h6"/>',
  // Containers: a stack of boxes
  ecs: '<path d="m12 3 7.5 4.2v8.6L12 20l-7.5-4.2V7.2Z"/><path d="m4.5 7.2 7.5 4.3 7.5-4.3"/><path d="M12 11.5V20"/>',
  // A workflow: steps connected in order
  stepfunctions: '<rect x="3" y="3.5" width="6" height="5" rx="1.3"/><rect x="15" y="9.5" width="6" height="5" rx="1.3"/><rect x="3" y="15.5" width="6" height="5" rx="1.3"/><path d="M9 6h3.5a2.5 2.5 0 0 1 2.5 2.5V9.5"/><path d="M15 12h-3a3 3 0 0 0-3 3v.5"/>',
  // A stream: parallel flowing lanes (shards)
  kinesis: '<path d="M3 7c3-2 5 2 9 0s6 2 9 0"/><path d="M3 12c3-2 5 2 9 0s6 2 9 0"/><path d="M3 17c3-2 5 2 9 0s6 2 9 0"/>',
  // Delivery: a stream filling a box
  firehose: '<path d="M3 5c2.5-1.6 4.5 1.6 7 0"/><path d="M3 9c2.5-1.6 4.5 1.6 7 0"/><path d="M10 7h3"/><path d="m11.5 5 2 2-2 2"/><path d="M14.5 11h6v8.5h-6Z"/><path d="M14.5 14h6"/>',
  // Email: an envelope
  ses: '<rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="m3.5 7 8.5 6.5L20.5 7"/>',
  // A relational database: a table grid
  rds: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 9.5h17"/><path d="M3.5 14.5h17"/><path d="M10 9.5v10"/>',
  // A cache: a lightning bolt in memory
  elasticache: '<rect x="3.5" y="6" width="17" height="12" rx="2"/><path d="m13 8.5-3 4h4l-3 4"/><path d="M7 18v2.5"/><path d="M17 18v2.5"/><path d="M7 3.5V6"/><path d="M17 3.5V6"/>',
  // A secret: a key
  secrets: '<circle cx="8" cy="12" r="4"/><path d="M12 12h9"/><path d="M18 12v3"/><path d="M15.5 12v2"/>',
  // An alarm: a bell
  cloudwatch: '<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15Z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  // Sign-in: a person with a check
  cognito: '<circle cx="10" cy="8" r="3.5"/><path d="M3.5 20c.6-3.6 3.2-5.5 6.5-5.5 1.4 0 2.6.3 3.6 1"/><path d="m15 18 2 2 4-4.5"/>',
};

export const iconSvgInner = (type: ServiceType, stroke = "#fff") => `<g fill="none" stroke="${stroke}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[type]}</g>`;
