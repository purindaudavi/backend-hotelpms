const router = require("express").Router();
const { searchWorkspace } = require("../services/workspace-search.service");

router.get("/", async (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  // Property membership is resolved by the shared authentication middleware.
  // Keep this check here as well: demo reads bypass the staff API allowlists.
  if (!["owner", "administrator"].includes(req.propertyRole) || !req.authorizedProperty) {
    return res.status(403).json({ message: "Search is currently available to the property Owner and Administrator only.", code: "PROPERTY_PERMISSION_DENIED" });
  }
  try {
    res.json(await searchWorkspace(req.authorizedProperty.property_id, req.query));
  } catch (error) { next(error); }
});

module.exports = router;
