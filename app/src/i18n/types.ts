// Tipos de los diccionarios. El español es la referencia: cada sección inglesa
// se declara como `Translation<typeof sección>` y TypeScript exige las mismas claves.

/** Texto con plural: se elige con `count`. */
export type Plural = { readonly one: string; readonly other: string };

export type Section = Readonly<Record<string, string | Plural>>;

export type Translation<S extends Section> = {
  readonly [K in keyof S]: S[K] extends string ? string : Plural;
};
