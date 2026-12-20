"""Exception hierarchy shared by all connectors."""


class DataEngineError(Exception):
    """Base class for every error raised by the data engine."""


class ConfigurationError(DataEngineError):
    """Required configuration is missing or invalid."""


class ConnectorAuthError(DataEngineError):
    """Credentials were rejected or lack permission on the source."""


class SourceUnavailableError(DataEngineError):
    """Transient source failure (timeouts, 5xx, rate limits) after retries were exhausted."""


class ExtractionError(DataEngineError):
    """The source returned data the connector could not process."""


class SchemaCompatibilityError(DataEngineError):
    """Requested fields do not exist or cannot be combined (e.g. GA4 dimension/metric mismatch)."""


class LoadError(DataEngineError):
    """Writing to the warehouse failed."""


class DataQualityError(DataEngineError):
    """One or more blocking data quality rules failed."""
