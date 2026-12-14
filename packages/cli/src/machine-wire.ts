// Wire constraints used in the oRPC and light-host documents and at the command boundary.
export const UNIT = /^(?:-\.mount|(?:[A-Za-z0-9_:]|\\x[0-9a-fA-F]{2})(?:[A-Za-z0-9:_.-]|\\x[0-9a-fA-F]{2})*(?:@(?:[A-Za-z0-9:_.-]|\\x[0-9a-fA-F]{2})+)?)$(?![\s\S])/;
export const PATTERN = /^[A-Za-z0-9:_.@*?\[\]!-]{1,255}$(?![\s\S])/;
export const SINCE = /^(?:[1-9][0-9]{0,5}[smhdw]|[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[ T][0-9]{2}:[0-9]{2}(?::[0-9]{2})?Z?)?)$(?![\s\S])/;
export const MAX_LINES = 2000;
