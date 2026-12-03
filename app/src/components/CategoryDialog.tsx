import { useMemo, useState, type FormEvent } from "react";
import { backend, errorMessage, type Category, type Id } from "../ipc";
import { flattenCategories } from "../tree";
import { Modal } from "./Modal";

type Props = {
  category: Category | null; // null = nueva
  defaultParentId: Id | null;
  /** Team de una categoría nueva (null = personal). */
  teamId: Id | null;
  /** Solo las categorías del mismo team. */
  categories: Category[];
  onSaved: (category: Category) => void;
  onClose: () => void;
};

export function CategoryDialog({
  category,
  defaultParentId,
  teamId,
  categories,
  onSaved,
  onClose,
}: Props) {
  const [name, setName] = useState(category?.name ?? "");
  const [parentId, setParentId] = useState<Id | null>(category?.parent_id ?? defaultParentId);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Una categoría no puede colgar de sí misma ni de sus descendientes.
  const options = useMemo(() => flattenCategories(categories, category?.id), [categories, category]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (!name.trim()) {
      setError("El nombre es obligatorio.");
      return;
    }
    setSaving(true);
    try {
      onSaved(
        await backend.categorySave({
          ...(category ? { id: category.id } : teamId ? { team_id: teamId } : {}),
          name: name.trim(),
          parent_id: parentId,
        }),
      );
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  };

  return (
    <Modal
      title={category ? "Editar categoría" : "Nueva categoría"}
      onClose={onClose}
      width={400}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" form="category-form" className="btn btn--primary" disabled={saving}>
            Guardar
          </button>
        </>
      }
    >
      <form id="category-form" className="form" onSubmit={submit} noValidate>
        <label className="field">
          <span className="field__label">Nombre</span>
          <input
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            aria-invalid={Boolean(error)}
            autoComplete="off"
          />
          {error && (
            <span className="form-error" role="alert">
              {error}
            </span>
          )}
        </label>
        <label className="field">
          <span className="field__label">Dentro de</span>
          <select value={parentId ?? ""} onChange={(e) => setParentId(e.target.value || null)}>
            <option value="">Nivel superior</option>
            {options.map(({ category: c, depth }) => (
              <option key={c.id} value={c.id}>
                {"  ".repeat(depth) + c.name}
              </option>
            ))}
          </select>
        </label>
      </form>
    </Modal>
  );
}
