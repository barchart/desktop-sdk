"""Reads state fixture lines (../fixtures/state/*.jsonl): one OpenfeedGatewayMessage each, in protobuf's standard JSON
mapping, with the restrictions of the TypeScript reader (js/test/support/proto-json.ts), so a line can't silently lose
precision or meaning.

int64 values are decimal strings, never numbers; enums are a name or a number the enum defines; bytes are canonical
base64; unknown fields, null, and two members of one oneof are errors; a float field's value has to be exact in
float32, since that's what the wire carries. The checks walk the message descriptors, then `json_format` parses the line,
and the message goes through the wire format once, as the Openfeed client hands messages over.
"""

import base64
import binascii
import json
import math
import re
import struct
from typing import Any

from google.protobuf import json_format
from google.protobuf.descriptor import Descriptor, EnumDescriptor, FieldDescriptor
from openfeed.generated import openfeed_api_pb2

_INT64 = {
    FieldDescriptor.TYPE_INT64,
    FieldDescriptor.TYPE_SINT64,
    FieldDescriptor.TYPE_SFIXED64,
    FieldDescriptor.TYPE_UINT64,
    FieldDescriptor.TYPE_FIXED64,
}
_INT32 = {
    FieldDescriptor.TYPE_INT32,
    FieldDescriptor.TYPE_SINT32,
    FieldDescriptor.TYPE_SFIXED32,
    FieldDescriptor.TYPE_UINT32,
    FieldDescriptor.TYPE_FIXED32,
}
_DECIMAL = re.compile(r"-?\d+")


class FixtureError(ValueError):
    """A fixture line that breaks the format."""


def _is_number(value: object) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool)


def _check_enum(field: FieldDescriptor, raw: object, where: str) -> None:
    values = field.enum_type
    if not isinstance(values, EnumDescriptor):
        msg = f"{where}: no enum type"
        raise FixtureError(msg)
    if isinstance(raw, str) and raw in values.values_by_name:
        return
    if isinstance(raw, int) and not isinstance(raw, bool) and raw in values.values_by_number:
        return
    msg = f"{where}: invalid {values.name} value {json.dumps(raw)}"
    raise FixtureError(msg)


def _check_float(field: FieldDescriptor, raw: object, where: str) -> None:
    if not _is_number(raw) or not math.isfinite(float(raw)):  # type: ignore[arg-type]
        msg = f"{where}: expected a finite number"
        raise FixtureError(msg)
    if field.type == FieldDescriptor.TYPE_FLOAT and struct.unpack("<f", struct.pack("<f", raw))[0] != raw:
        msg = f"{where}: {raw} isn't exact in float32, so it changes on the wire"
        raise FixtureError(msg)


def _check_scalar(field: FieldDescriptor, raw: object, where: str) -> None:
    kind = field.type
    if kind in _INT64:
        if not isinstance(raw, str) or not _DECIMAL.fullmatch(raw):
            msg = f"{where}: int64 values must be decimal strings, got {json.dumps(raw)}"
            raise FixtureError(msg)
    elif kind in _INT32:
        if not isinstance(raw, int) or isinstance(raw, bool):
            msg = f"{where}: expected a whole number"
            raise FixtureError(msg)
    elif kind in {FieldDescriptor.TYPE_FLOAT, FieldDescriptor.TYPE_DOUBLE}:
        _check_float(field, raw, where)
    elif kind == FieldDescriptor.TYPE_ENUM:
        _check_enum(field, raw, where)
    elif kind == FieldDescriptor.TYPE_BOOL:
        if not isinstance(raw, bool):
            msg = f"{where}: expected a boolean"
            raise FixtureError(msg)
    elif kind == FieldDescriptor.TYPE_STRING:
        if not isinstance(raw, str):
            msg = f"{where}: expected a string"
            raise FixtureError(msg)
    elif kind == FieldDescriptor.TYPE_BYTES:
        _check_bytes(raw, where)
    else:
        msg = f"{where}: the fixture reader doesn't support the field type {kind}"
        raise FixtureError(msg)


def _check_bytes(raw: object, where: str) -> None:
    if not isinstance(raw, str):
        msg = f"{where}: bytes must be a base64 string"
        raise FixtureError(msg)
    try:
        canonical = base64.b64encode(base64.b64decode(raw, validate=True)).decode() == raw
    except binascii.Error:
        canonical = False
    if not canonical:
        msg = f"{where}: invalid base64"
        raise FixtureError(msg)


def _check_message(descriptor: Descriptor, raw: object, where: str) -> None:
    if not isinstance(raw, dict):
        msg = f"{where}: expected a JSON object for {descriptor.name}"
        raise FixtureError(msg)
    fields = {field.json_name: field for field in descriptor.fields}
    oneofs: dict[str, list[str]] = {}
    for key, value in raw.items():
        field = fields.get(key)
        at = f"{where}.{key}"
        if field is None:
            msg = f'{at}: {descriptor.name} has no field "{key}"'
            raise FixtureError(msg)
        if value is None:
            msg = f"{at}: null isn't allowed; leave the field out"
            raise FixtureError(msg)
        if field.containing_oneof is not None:
            oneofs.setdefault(field.containing_oneof.name, []).append(key)
        if field.message_type is not None and field.message_type.GetOptions().map_entry:
            msg = f"{at}: the fixture reader doesn't support map fields"
            raise FixtureError(msg)
        if field.is_repeated:
            if not isinstance(value, list):
                msg = f"{at}: expected an array"
                raise FixtureError(msg)
            for i, item in enumerate(value):
                _check_value(field, item, f"{at}[{i}]")
        else:
            _check_value(field, value, at)
    for members in oneofs.values():
        if len(members) > 1:
            msg = f"{where}: the oneof members {' and '.join(members)} are both set"
            raise FixtureError(msg)


def _check_value(field: FieldDescriptor, raw: object, where: str) -> None:
    if raw is None:
        msg = f"{where}: null isn't allowed"
        raise FixtureError(msg)
    if field.type == FieldDescriptor.TYPE_MESSAGE:
        if not isinstance(field.message_type, Descriptor):
            msg = f"{where}: no message type"
            raise FixtureError(msg)
        _check_message(field.message_type, raw, where)
    else:
        _check_scalar(field, raw, where)


def decode_fixture_line(line: str, where: str) -> openfeed_api_pb2.OpenfeedGatewayMessage:
    """One fixture line as the message the SDK receives; raises FixtureError if it breaks the format."""
    raw: Any = json.loads(line)
    gateway = openfeed_api_pb2.OpenfeedGatewayMessage.DESCRIPTOR
    assert isinstance(gateway, Descriptor)
    _check_message(gateway, raw, where)
    try:
        parsed = json_format.Parse(line, openfeed_api_pb2.OpenfeedGatewayMessage())
    except json_format.ParseError as error:
        msg = f"{where}: {error}"
        raise FixtureError(msg) from error
    decoded = openfeed_api_pb2.OpenfeedGatewayMessage.FromString(parsed.SerializeToString())
    if decoded != parsed:
        msg = f"{where}: the message changed on the wire"
        raise FixtureError(msg)
    return decoded
