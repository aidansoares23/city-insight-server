const { parseReport, recordClientError } = require("../services/admin/clientErrorLog");

/** POST /api/client-errors: { message, stack?, page?, source?, build? } -> 204, whether or not it was kept. */
function reportClientError(req, res) {
  const report = parseReport(req.body);
  recordClientError(report);
  // JSON-quoted: a newline in a reported message can't start a fake log line.
  console.warn(`[client-error] id=${req.id ?? "-"} ${JSON.stringify(report.page)}: ${JSON.stringify(report.message)}`);
  res.status(204).end();
}

module.exports = { reportClientError };
