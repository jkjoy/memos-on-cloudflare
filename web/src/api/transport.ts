import {
  type DescMessage,
  type DescMethodUnary,
  fromJson,
  getOption,
  type JsonObject,
  type JsonValue,
  type MessageInitShape,
  toJson,
} from "@bufbuild/protobuf";
import { isReflectMessage, type ReflectMessage, reflect } from "@bufbuild/protobuf/reflect";
import { BinaryWriter } from "@bufbuild/protobuf/wire";
import { Code, ConnectError, type ContextValues, createContextValues, type Interceptor, type Transport } from "@connectrpc/connect";
import { runUnaryCall } from "@connectrpc/connect/protocol";
import { http } from "../types/proto/google/api/annotations_pb";

const statusCodes: Record<number, Code> = {
  400: Code.InvalidArgument,
  401: Code.Unauthenticated,
  403: Code.PermissionDenied,
  404: Code.NotFound,
  409: Code.AlreadyExists,
  412: Code.FailedPrecondition,
  413: Code.ResourceExhausted,
  429: Code.ResourceExhausted,
  501: Code.Unimplemented,
  503: Code.Unavailable,
};

function jsonField(path: string) {
  return path.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function appendQuery(params: URLSearchParams, key: string, value: JsonValue) {
  if (Array.isArray(value)) {
    for (const item of value) appendQuery(params, key, item);
  } else if (value !== null && typeof value === "object") {
    for (const [field, item] of Object.entries(value)) appendQuery(params, `${key}.${field}`, item);
  } else if (value !== null) {
    params.append(key, String(value));
  }
}

function encodeErrorInfo(detail: JsonObject) {
  const writer = new BinaryWriter();
  if (typeof detail.reason === "string") writer.tag(1, 2).string(detail.reason);
  if (typeof detail.domain === "string") writer.tag(2, 2).string(detail.domain);
  const metadata = detail.metadata;
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    for (const [key, value] of Object.entries(metadata)) {
      if (typeof value === "string") {
        writer.tag(3, 2).fork().tag(1, 2).string(key).tag(2, 2).string(value).join();
      }
    }
  }
  return writer.finish();
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function preserveAttachmentPublicUrls(message: ReflectMessage, json: JsonValue) {
  if (!isJsonObject(json)) return;
  if (message.desc.typeName === "memos.api.Attachment") {
    if (typeof json.publicUrl === "string") {
      Object.defineProperty(message.message, "publicUrl", { value: json.publicUrl, enumerable: true });
    }
    return;
  }

  for (const field of message.fields) {
    if (!field.message || !message.isSet(field)) continue;
    const value = json[field.jsonName] ?? json[field.name];
    if (field.fieldKind === "message" && value !== undefined) {
      preserveAttachmentPublicUrls(message.get(field), value);
    } else if (field.fieldKind === "list" && Array.isArray(value)) {
      for (const [index, item] of message.get(field).entries()) {
        if (isReflectMessage(item)) preserveAttachmentPublicUrls(item, value[index]);
      }
    } else if (field.fieldKind === "map" && isJsonObject(value)) {
      for (const [key, item] of message.get(field)) {
        const rawItem = value[String(key)];
        if (isReflectMessage(item) && rawItem !== undefined) preserveAttachmentPublicUrls(item, rawItem);
      }
    }
  }
}

export function createRestTransport(interceptors: Interceptor[] = []): Transport {
  return {
    unary<I extends DescMessage, O extends DescMessage>(
      method: DescMethodUnary<I, O>,
      signal: AbortSignal | undefined,
      timeoutMs: number | undefined,
      header: HeadersInit | undefined,
      input: MessageInitShape<I>,
      contextValues?: ContextValues,
    ) {
      const rule = getOption(method, http);
      const pattern = rule.pattern;
      if (!pattern.case || pattern.case === "custom") throw new ConnectError("Missing REST binding", Code.Unimplemented);
      const requestMethod = pattern.case.toUpperCase();

      return runUnaryCall<I, O>({
        signal,
        timeoutMs,
        interceptors,
        req: {
          stream: false,
          service: method.parent,
          method,
          url: window.location.origin,
          requestMethod,
          header: new Headers(header),
          message: input,
          contextValues: contextValues ?? createContextValues(),
        },
        async next(req) {
          const data = toJson(method.input, req.message) as JsonObject;
          const pathFields = new Set<string>();
          const path = pattern.value.replace(/\{([\w.]+)(?:=([^}]+))?\}/g, (_, rawField: string, template?: string) => {
            const [first, ...fields] = rawField.split(".").map(jsonField);
            pathFields.add(first);
            let value: JsonValue | undefined = data[first];
            for (const field of fields) {
              value = value && typeof value === "object" && !Array.isArray(value) ? value[field] : undefined;
            }
            if (typeof value !== "string" || !value) throw new ConnectError(`${rawField} is required`, Code.InvalidArgument);
            const segments = template ? value.split("/") : [value];
            if (template) {
              const expected = template.split("/");
              if (
                expected.length !== segments.length ||
                expected.some((segment, index) => segment !== "*" && segment !== segments[index]) ||
                segments.some((segment) => !segment || segment === "." || segment === "..")
              ) {
                throw new ConnectError(`Invalid resource name: ${value}`, Code.InvalidArgument);
              }
            }
            return segments.map(encodeURIComponent).join("/");
          });

          const url = new URL(path, req.url);
          const bodyField = jsonField(rule.body);
          if (bodyField !== "*") {
            for (const [key, value] of Object.entries(data)) {
              if (key !== bodyField && !pathFields.has(key)) appendQuery(url.searchParams, key, value);
            }
          }

          const headers = new Headers(req.header);
          const body = bodyField === "*" ? data : data[bodyField];
          if (body !== undefined) headers.set("Content-Type", "application/json");
          const response = await fetch(url, {
            method: req.requestMethod,
            headers,
            credentials: "include",
            signal: req.signal,
            body: body === undefined ? undefined : JSON.stringify(body),
          });

          if (!response.ok) {
            const failure: { code?: number; message?: string; error?: string; details?: JsonObject[] } = await response
              .json()
              .catch(() => ({}));
            const error = new ConnectError(
              failure.message || failure.error || response.statusText,
              failure.code || statusCodes[response.status] || Code.Internal,
              response.headers,
            );
            for (const detail of Array.isArray(failure.details) ? failure.details : []) {
              if (detail?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo") {
                error.details.push({
                  type: "google.rpc.ErrorInfo",
                  value: encodeErrorInfo(detail),
                });
              }
            }
            throw error;
          }
          const result: JsonValue = response.status === 204 ? {} : await response.json();
          const message = fromJson(method.output, result, { ignoreUnknownFields: true });
          preserveAttachmentPublicUrls(reflect(method.output, message), result);
          return {
            stream: false,
            service: method.parent,
            method,
            header: response.headers,
            trailer: new Headers(),
            message,
          };
        },
      });
    },
    async stream() {
      throw new ConnectError("Streaming is unavailable through this transport", Code.Unimplemented);
    },
  };
}
