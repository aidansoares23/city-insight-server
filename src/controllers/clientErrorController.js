const { parseReport, recordClientError } = require("../services/admin/clientErrorLog");

/** POST /api/client-errors: { message, stack?, page?, source?, build? } -> 204, whether or not it was kept. */
function reportClientError(req, res) {
  const report = parseReport(req.body);
  recordClientError(report);
  console.warn(`[client-error] id=${req.id ?? "-"} ${report.page}: ${report.message}`);
  res.status(204).end();
}

module.exports = { reportClientError };
