/// <reference types="vite/client" />
import ts from "typescript";

// A protobuf schema read from the ts-proto declarations that @openfeed/sdk-js ships. The package is generated without
// fromJSON or toJSON, and doesn't ship its .proto files, but the declarations describe every message as the decoder
// produces it, which is all a JSON reader needs: Long is int64, Uint8Array is bytes, a declared enum is an enum, an
// interface is a message, T[] is repeated, `name?:` is a oneof member (ts-proto's oneof=properties output), and
// `name: T | undefined` is an optional message.

export type FieldType =
    | { kind: "number" }
    | { kind: "string" }
    | { kind: "boolean" }
    | { kind: "int64" }
    | { kind: "bytes" }
    | { kind: "enum"; name: string }
    | { kind: "message"; name: string }
    | { kind: "unsupported"; text: string };

export interface FieldSchema {
    name: string;
    type: FieldType;
    repeated: boolean;
    oneofMember: boolean;
}

export interface EnumSchema {
    name: string;
    byName: Map<string, number>;
    byNumber: Map<number, string>;
}

export interface ProtoSchema {
    messages: Map<string, Map<string, FieldSchema>>;
    enums: Map<string, EnumSchema>;
}

// openfeed.d.ts, openfeed_api.d.ts and openfeed_instrument.d.ts, as text; nodeLinker node-modules puts the package here
const declarations = import.meta.glob<string>("../../node_modules/@openfeed/sdk-js/dist/generated/openfeed*.d.ts", {
    query: "?raw",
    import: "default",
    eager: true,
});

const addUnique = <T>(map: Map<string, T>, name: string, value: T) => {
    if (map.has(name)) {
        throw new Error(`proto-schema: ${name} is declared more than once`);
    }
    map.set(name, value);
};

const propertyName = (name: ts.PropertyName): string => {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name)) {
        return name.text;
    }
    throw new Error(`proto-schema: unsupported property name ${ts.SyntaxKind[name.kind]}`);
};

const enumValue = (initializer: ts.Expression | undefined): number => {
    if (initializer && ts.isNumericLiteral(initializer)) {
        return Number(initializer.text);
    }
    if (
        initializer &&
        ts.isPrefixUnaryExpression(initializer) &&
        initializer.operator === ts.SyntaxKind.MinusToken &&
        ts.isNumericLiteral(initializer.operand)
    ) {
        return -Number(initializer.operand.text);
    }
    throw new Error("proto-schema: enum members must have numeric initializers");
};

const parseEnum = (declaration: ts.EnumDeclaration): EnumSchema => {
    const byName = new Map<string, number>();
    const byNumber = new Map<number, string>();
    // UNRECOGNIZED (-1) is ts-proto's catch-all for unknown wire values, not a value of the proto enum
    for (const member of declaration.members.filter((m) => propertyName(m.name) !== "UNRECOGNIZED")) {
        const name = propertyName(member.name);
        const value = enumValue(member.initializer);
        byName.set(name, value);
        if (!byNumber.has(value)) {
            byNumber.set(value, name);
        }
    }
    return { name: declaration.name.text, byName, byNumber };
};

const typeOfName = (name: string, messages: Map<string, unknown>, enums: Map<string, EnumSchema>): FieldType | undefined => {
    if (name === "Long") {
        return { kind: "int64" };
    }
    if (name === "Uint8Array") {
        return { kind: "bytes" };
    }
    if (enums.has(name)) {
        return { kind: "enum", name };
    }
    if (messages.has(name)) {
        return { kind: "message", name };
    }
    return undefined;
};

const parseType = (node: ts.TypeNode, messages: Map<string, unknown>, enums: Map<string, EnumSchema>): { type: FieldType; repeated: boolean } => {
    let current = node;
    if (ts.isUnionTypeNode(current)) {
        const rest = current.types.filter((t) => t.kind !== ts.SyntaxKind.UndefinedKeyword);
        if (rest.length !== 1) {
            return { type: { kind: "unsupported", text: node.getText() }, repeated: false };
        }
        [current] = rest;
    }

    const repeated = ts.isArrayTypeNode(current);
    if (ts.isArrayTypeNode(current)) {
        current = current.elementType;
    }

    if (current.kind === ts.SyntaxKind.NumberKeyword) {
        return { type: { kind: "number" }, repeated };
    }
    if (current.kind === ts.SyntaxKind.StringKeyword) {
        return { type: { kind: "string" }, repeated };
    }
    if (current.kind === ts.SyntaxKind.BooleanKeyword) {
        return { type: { kind: "boolean" }, repeated };
    }
    const named =
        ts.isTypeReferenceNode(current) && ts.isIdentifier(current.typeName) ? typeOfName(current.typeName.text, messages, enums) : undefined;
    // kept rather than thrown, so the rest of the schema loads; a fixture that uses such a field fails
    return { type: named ?? { kind: "unsupported", text: current.getText() }, repeated };
};

const buildSchema = (): ProtoSchema => {
    const files = Object.entries(declarations);
    if (files.length === 0) {
        throw new Error("proto-schema: no declarations found in @openfeed/sdk-js");
    }
    const interfaces = new Map<string, ts.InterfaceDeclaration>();
    const enums = new Map<string, EnumSchema>();
    for (const [file, text] of files) {
        const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
        for (const statement of source.statements) {
            if (ts.isInterfaceDeclaration(statement) && !statement.typeParameters) {
                addUnique(interfaces, statement.name.text, statement);
            } else if (ts.isEnumDeclaration(statement)) {
                addUnique(enums, statement.name.text, parseEnum(statement));
            }
        }
    }

    const messages = new Map<string, Map<string, FieldSchema>>();
    for (const [name, declaration] of interfaces) {
        const fields = new Map<string, FieldSchema>();
        for (const member of declaration.members) {
            if (!ts.isPropertySignature(member) || !member.type) {
                throw new Error(`proto-schema: unexpected member in ${name}`);
            }
            const fieldName = propertyName(member.name);
            const { type, repeated } = parseType(member.type, interfaces, enums);
            fields.set(fieldName, { name: fieldName, type, repeated, oneofMember: member.questionToken !== undefined });
        }
        messages.set(name, fields);
    }
    return { messages, enums };
};

/** The schema of every Openfeed message. */
export const openfeedSchema: ProtoSchema = buildSchema();
