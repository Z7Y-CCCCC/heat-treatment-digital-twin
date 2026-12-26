using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.RegularExpressions;
using HeatTreatment.DigitalTwin.Backend;
using Newtonsoft.Json.Linq;

namespace HeatTreatment.DigitalTwin.Runtime
{
    // Only the collector sets the validity window. Clients can expire a sample
    // while the stream is silent, and measure remaining TTL from the frame's
    // own clock so client/collector clock skew cannot invalidate or extend data.
    internal static class CollectorPointDisplay
    {
        private static readonly Regex AlarmConditionRegex = new Regex(
            @"^(>=|<=|!=|==|=|>|<)([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?)$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex AlarmRecordRoleRegex = new Regex(
            @"^(?:(?:txt|date1|date2|num|state)_record|alarm_(?:text|start|end|number|state)_record)$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex LegacyAlarmNameRegex = new Regex(
            @"^bj\d+$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static bool TryLong(JToken token, out long value)
        {
            value = 0;
            if (token == null || token.Type == JTokenType.Null || token.Type == JTokenType.Boolean) return false;
            if (token.Type == JTokenType.Integer) { value = token.Value<long>(); return true; }
            if (token.Type == JTokenType.Float)
            {
                var d = token.Value<double>();
                if (double.IsNaN(d) || double.IsInfinity(d)) return false;
                value = (long)Math.Round(d);
                return true;
            }
            return long.TryParse(token.ToString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out value);
        }

        private static bool TryNumeric(JToken token, out double value)
        {
            value = 0d;
            if (token == null || token.Type == JTokenType.Null || token.Type == JTokenType.Object || token.Type == JTokenType.Array) return false;
            if (token.Type == JTokenType.Boolean) { value = token.Value<bool>() ? 1d : 0d; return true; }
            if (token.Type == JTokenType.Integer || token.Type == JTokenType.Float)
            {
                value = token.Value<double>();
                return !double.IsNaN(value) && !double.IsInfinity(value);
            }
            var text = token.ToString().Trim();
            if (string.IsNullOrEmpty(text)) return false;
            if (bool.TryParse(text, out var booleanValue)) { value = booleanValue ? 1d : 0d; return true; }
            return double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out value)
                && !double.IsNaN(value) && !double.IsInfinity(value);
        }

        private static bool? EvaluateAlarmCondition(JToken token, string condition)
        {
            var text = string.IsNullOrWhiteSpace(condition)
                ? "!=0"
                : string.Concat(condition.Where(character => !char.IsWhiteSpace(character)));
            var match = AlarmConditionRegex.Match(text);
            if (!match.Success) return null;
            if (!double.TryParse(match.Groups[2].Value, NumberStyles.Float, CultureInfo.InvariantCulture, out var threshold)
                || double.IsNaN(threshold) || double.IsInfinity(threshold))
            {
                return null;
            }
            if (!TryNumeric(token, out var number)) return null;
            switch (match.Groups[1].Value)
            {
                case "=":
                case "==": return number == threshold;
                case "!=": return number != threshold;
                case ">": return number > threshold;
                case "<": return number < threshold;
                case ">=": return number >= threshold;
                case "<=": return number <= threshold;
                default: return null;
            }
        }

        private static bool IsAlarmTrigger(DataPointDto point)
        {
            if (point == null) return false;
            if (!string.IsNullOrWhiteSpace(point.AlarmRecordRole)) return false;
            var role = (point.ValueRole ?? point.Name ?? string.Empty).Trim();
            if (!string.IsNullOrEmpty(role) && AlarmRecordRoleRegex.IsMatch(role)) return false;
            return string.Equals(point.PointKind, "alarm", StringComparison.OrdinalIgnoreCase)
                || (!string.IsNullOrWhiteSpace(point.Name) && LegacyAlarmNameRegex.IsMatch(point.Name.Trim()));
        }

        private static long ValidityWindowMs(JObject meta, DataPointDto point)
        {
            if (TryLong(meta?["ttlMs"], out var ttl) && ttl > 0) return ttl;
            long interval = 1000;
            if (TryLong(meta?["sample_interval_ms"], out var metaInterval) && metaInterval > 0) interval = metaInterval;
            else if (point?.SampleIntervalMs.HasValue == true && point.SampleIntervalMs.Value > 0) interval = point.SampleIntervalMs.Value;
            return Math.Max(6000L, interval * 3L);
        }

        // Only store ordering keys, never a second copy of each device frame.
        internal sealed class FrameOrder
        {
            private readonly Dictionary<string, (long session, long sequence)> _last = new Dictionary<string, (long, long)>();
            private long _currentSession;
            private long _retiredSession;
            public void Clear(bool factoryChanged)
            {
                _last.Clear();
                _retiredSession = factoryChanged ? 0 : Math.Max(_currentSession, _retiredSession);
                _currentSession = 0;
            }
            public bool Accept(string id, JObject frame)
            {
                _last.TryGetValue(id, out var last);
                TryLong(frame["sessionId"], out var session);
                if (session > 0 && (session <= _retiredSession || session < _currentSession)) return false;
                if (frame.Value<bool?>("motionInputOnly") == true)
                    return session == 0 || session >= last.session;
                if (session < last.session) return false;
                var ordered = session > 0;
                if (!TryLong(frame[ordered ? "sequence" : "timestamp"], out var sequence) || sequence <= 0)
                    return !ordered && last.sequence == 0;
                if (!ordered && frame["sourceMode"] == null) return true;
                if (session == last.session && sequence <= last.sequence)
                    return sequence == last.sequence && Online(frame) == false && frame["connectionStatusTimestamp"] != null;
                if (ordered) _currentSession = session;
                _last[id] = (session, sequence);
                return true;
            }
        }

        internal static long MinFrameValidityMs(JObject frame, IEnumerable<DataPointDto> points = null)
        {
            var minMs = long.MaxValue;
            if (frame?["pointMeta"] is JObject pointMeta)
            {
                foreach (var property in pointMeta.Properties())
                {
                    if (property.Value is JObject meta)
                    {
                        var window = ValidityWindowMs(meta, null);
                        if (window < minMs) minMs = window;
                    }
                }
            }
            if (minMs == long.MaxValue && points != null)
            {
                foreach (var point in points)
                {
                    if (point == null) continue;
                    var window = ValidityWindowMs(null, point);
                    if (window < minMs) minMs = window;
                }
            }
            return minMs == long.MaxValue ? 6000L : minMs;
        }

        private static long StreamSilenceMs(JObject frame, long now, long receivedAtMs)
        {
            var cachedAgeMs = TryLong(frame?["cachedAgeMs"], out var age) && age > 0 ? age : 0L;
            return now - (receivedAtMs - cachedAgeMs);
        }

        internal static bool? Online(JObject frame)
        {
            var token = frame?["communicationOnline"];
            return token?.Type == JTokenType.Boolean ? token.Value<bool>() : (bool?)null;
        }

        internal static bool? Online(JObject frame, long now, long? receivedAtMs)
        {
            var communication = Online(frame);
            if (!communication.HasValue) return null;
            if (!communication.Value) return false;
            if (receivedAtMs.HasValue && TryLong(frame?["timestamp"], out var frameAt) && frameAt > 0)
            {
                if (StreamSilenceMs(frame, now, receivedAtMs.Value) > MinFrameValidityMs(frame) * 2L) return false;
            }
            return true;
        }

        internal static string Quality(JObject frame, DataPointDto point, string category, string key, long now, long? receivedAtMs = null)
        {
            if (frame == null || point == null) return "bad";
            var meta = (frame["pointMeta"] as JObject)?[category + "." + key] as JObject;
            var plc = (string)frame["sourceMode"] == "integrated_plc" || (string)meta?["sourceMode"] == "integrated_plc";
            if (string.Equals(point.AccessType?.Trim(), "WRITE", StringComparison.OrdinalIgnoreCase)
                || (meta?["id"] != null && meta["id"].ToString() != point.Id.ToString(CultureInfo.InvariantCulture))
                || (point.DeviceId != null && frame["furnace_id"] != null && point.DeviceId != frame["furnace_id"].ToString())
                || (point.PlcTag != null && meta?["configuredTag"]?.Type == JTokenType.String && point.PlcTag != (string)meta["configuredTag"])
                || (!string.IsNullOrEmpty(point.ConfigVersion) && meta?["configVersion"]?.Type == JTokenType.String && (string)meta["configVersion"] != point.ConfigVersion))
                return "bad";
            var group = (frame["quality"] as JObject)?[category] as JObject;
            var quality = group?[key]?.ToString();
            var hasMetaAt = TryLong(meta?["timestamp"], out var at) && at > 0;
            if (!plc && !hasMetaAt) return quality ?? (point.Name == null ? null : group?[point.Name]?.ToString()) ?? "bad";
            if (plc && (meta?["id"] == null || !hasMetaAt)) return "bad";
            if (quality != "good") return quality ?? "bad";
            var hasFrameClock = TryLong(frame["timestamp"], out var frameAt) && frameAt > 0;
            if (hasFrameClock && at > frameAt + 5000) return "unknown";
            long deadline;
            if (meta?["expiresAt"] != null && meta["expiresAt"].Type != JTokenType.Null)
            {
                if (!TryLong(meta["expiresAt"], out deadline) || deadline < at) return "bad";
            }
            else
            {
                // Legacy frames without expiresAt still enforce bounded validity.
                deadline = at + ValidityWindowMs(meta, point);
            }
            if (receivedAtMs.HasValue && hasFrameClock)
            {
                var remainingMs = deadline - frameAt;
                var cachedAgeMs = TryLong(frame["cachedAgeMs"], out var age) && age > 0 ? age : 0L;
                var localDeadline = receivedAtMs.Value - cachedAgeMs + remainingMs;
                return now > localDeadline ? "stale" : quality;
            }
            return now > deadline ? "stale" : quality;
        }

        internal static string FieldQuality(JObject frame, string category, string key, long now, long? receivedAtMs = null)
        {
            if (frame == null) return "bad";
            var group = (frame["quality"] as JObject)?[category] as JObject;
            var quality = group?[key]?.ToString();
            var meta = (frame["pointMeta"] as JObject)?[category + "." + key] as JObject;
            var plc = (string)frame["sourceMode"] == "integrated_plc" || (string)meta?["sourceMode"] == "integrated_plc";
            if (quality != null && !string.Equals(quality, "good", StringComparison.OrdinalIgnoreCase)) return quality;
            if (quality == null && plc) return "unknown";
            if (meta != null && TryLong(meta["timestamp"], out var at) && at > 0)
            {
                var hasFrameClock = TryLong(frame["timestamp"], out var frameAt) && frameAt > 0;
                if (hasFrameClock && at > frameAt + 5000) return "unknown";
                long deadline;
                if (meta["expiresAt"] != null && meta["expiresAt"].Type != JTokenType.Null)
                {
                    if (!TryLong(meta["expiresAt"], out deadline) || deadline < at) return "bad";
                }
                else
                {
                    deadline = at + ValidityWindowMs(meta, null);
                }
                if (receivedAtMs.HasValue && hasFrameClock)
                {
                    var cachedAgeMs = TryLong(frame["cachedAgeMs"], out var age) && age > 0 ? age : 0L;
                    return now > receivedAtMs.Value - cachedAgeMs + (deadline - frameAt) ? "stale" : "good";
                }
                return now > deadline ? "stale" : "good";
            }
            return quality ?? "good";
        }

        internal static bool TokenBool(JToken token)
        {
            if (token == null || token.Type == JTokenType.Null) return false;
            if (token.Type == JTokenType.Boolean) return token.Value<bool>();
            if (token.Type == JTokenType.Integer || token.Type == JTokenType.Float) return Math.Abs(token.Value<double>()) > double.Epsilon;
            var value = token.ToString().Trim().ToLowerInvariant();
            return value == "1" || value == "true" || value == "on" || value == "running" || value == "alarm";
        }

        internal static bool IsRunning(JObject frame, long now, long? receivedAtMs = null)
        {
            if (frame == null) return false;
            foreach (var categoryName in new[] { "status", "motors", "mechanisms" })
            {
                if (!(frame[categoryName] is JObject category)) continue;
                foreach (var property in category.Properties())
                {
                    var name = property.Name.ToLowerInvariant();
                    if (!(name.Contains("run") || name.Contains("fan") || name.Contains("stir") || name.Contains("运行"))) continue;
                    if (FieldQuality(frame, categoryName, property.Name, now, receivedAtMs) != "good") continue;
                    if (TokenBool(property.Value)) return true;
                }
            }
            return false;
        }

        internal static bool HasActiveAlarm(JObject frame, IEnumerable<DataPointDto> points, long now, long? receivedAtMs = null)
        {
            if (frame == null) return false;
            // Authoritative collector evaluation covers inverted (=0), numeric
            // thresholds (>850), and alarm_record_role exclusion without duplicating
            // backend alarm semantics across clients.
            if (frame["alarmSummary"] is JObject summary)
            {
                if (summary["quality"]?.ToString() != "good" || !TokenBool(summary["active"])) return false;
                if (receivedAtMs.HasValue && TryLong(frame["timestamp"], out var frameAt) && frameAt > 0)
                {
                    if (StreamSilenceMs(frame, now, receivedAtMs.Value) > MinFrameValidityMs(frame, points)) return false;
                }
                return true;
            }
            var list = points as IList<DataPointDto> ?? (points != null ? new List<DataPointDto>(points) : null);
            var hasConfiguredAlarms = false;
            if (list != null)
            {
                foreach (var point in list)
                {
                    if (!IsAlarmTrigger(point)) continue;
                    hasConfiguredAlarms = true;
                    var category = string.IsNullOrWhiteSpace(point.Category) ? "analog" : point.Category;
                    var key = string.IsNullOrWhiteSpace(point.ValueRole) ? (point.Name ?? string.Empty) : point.ValueRole;
                    if (Quality(frame, point, category, key, now, receivedAtMs) == "good"
                        && EvaluateAlarmCondition(frame[category]?[key], point.AlarmCondition) == true)
                    {
                        return true;
                    }
                }
            }
            if (hasConfiguredAlarms) return false;
            return FieldQuality(frame, "status", "alarm", now, receivedAtMs) == "good" && TokenBool(frame["status"]?["alarm"]);
        }
    }
}
